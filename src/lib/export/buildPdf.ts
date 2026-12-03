import { PDFDocument, degrees } from 'pdf-lib'
import type { PDFImage, PDFPage } from 'pdf-lib'
import fontkit from '@pdf-lib/fontkit'
import { inDrawOrder, kindOf } from '../../features/registry'
import { createFontResolver } from './fonts'
import { splitRedacted } from './redacted'
import { scrubPage } from './scrub'
import { apply, invert, rectToPdfWith, viewTransform } from './transform'
import type { Matrix, ViewBox } from './transform'
import { totalRotation } from '../../types'
import type {
  DocDecorations,
  EditorElement,
  ExportCtx,
  FormField,
  FormValue,
  Line,
  Page,
  SourceDoc,
  TextBlock,
} from '../../types'

export interface ExportState {
  sources: Record<string, SourceDoc>
  pages: Page[]
  elements: EditorElement[]
  linesById: Record<string, Line>
  blocksById: Record<string, TextBlock>
  formFields: Record<string, FormField[]>
  formValues: Record<string, FormValue>
  decorations: DocDecorations
  fileName: string
}

export interface ExportOptions {
  /** subset and order of pages to write; defaults to every page */
  pageIds?: string[]
  flattenForms?: boolean
  redactDpi?: number
  password?: {
    userPassword: string
    ownerPassword?: string
  }
  onProgress?: (message: string, fraction: number) => void
}

/** Pages whose form widgets were removed while cutting them from the rest. */
export interface CleanedPages {
  pageIds: Set<string>
  /** `${pageId}\n${field name}` for values already painted into the page */
  filled: Set<string>
}

/** Hooks other features install so buildPdf stays free of their imports. */
export interface ExportPlugins {
  /** page ids whose content must be rasterised (redaction) */
  rasterizePages?: (state: ExportState, pageIds: string[]) => string[]
  /** `flattened` is a one-page PDF of everything the redactions may cover */
  rasterize?: (
    state: ExportState,
    page: Page,
    dpi: number,
    flattened: Uint8Array,
  ) => Promise<{ bytes: Uint8Array; mime: 'image/png' | 'image/jpeg' } | null>
  applyForms?: (
    doc: PDFDocument,
    state: ExportState,
    mode: 'inplace' | 'rebuild',
    ctxForPage: (pageId: string) => ExportCtx | null,
    flatten: boolean,
    cleaned?: CleanedPages,
  ) => Promise<void>
  drawDecorations?: (state: ExportState, ctx: ExportCtx, index: number, total: number) => Promise<void>
  embedImage?: (doc: PDFDocument, assetId: string) => Promise<PDFImage | null>
  lookupEmbeddedFont?: (
    state: ExportState,
    fontKey: string,
  ) => Promise<{ bytes: Uint8Array; name: string } | null>
  encrypt?: (bytes: Uint8Array, password: NonNullable<ExportOptions['password']>) => Promise<Uint8Array>
}

const plugins: ExportPlugins = {}

export function registerExportPlugin(p: Partial<ExportPlugins>): void {
  Object.assign(plugins, p)
}

export type ExportStrategy = 'inplace' | 'rebuild'

/** Unrotated PDF page size for a model page. */
export function unrotatedSize(page: Page): { width: number; height: number } {
  const rot = totalRotation(page)
  return rot === 90 || rot === 270
    ? { width: page.height, height: page.width }
    : { width: page.width, height: page.height }
}

/** True when some page of the source is not carried into the output as itself. */
function leavesPagesOut(state: ExportState, docId: string, pages: Page[]): boolean {
  const shown = new Set<number>()
  for (const p of pages) {
    if (p.source.kind === 'pdf' && p.source.docId === docId) shown.add(p.source.pageIndex)
  }
  return shown.size < state.sources[docId].pageCount
}

/**
 * In-place keeps the original document object (and with it the AcroForm,
 * outlines and metadata). It is only possible while every page still comes
 * from the one source document, none has been left out and nothing has to be
 * rasterised: an object pdf-lib has loaded is written even when its page was
 * removed.
 */
export function chooseStrategy(state: ExportState, pageIds: string[]): ExportStrategy {
  const pages = state.pages.filter((p) => pageIds.includes(p.id))
  const docIds = new Set<string>()
  for (const p of pages) {
    if (p.source.kind === 'blank') return 'rebuild'
    docIds.add(p.source.docId)
  }
  if (docIds.size !== 1) return 'rebuild'
  if (leavesPagesOut(state, [...docIds][0], pages)) return 'rebuild'
  const redacted = plugins.rasterizePages?.(state, pageIds) ?? []
  return redacted.length ? 'rebuild' : 'inplace'
}

async function loadSourceDoc(src: SourceDoc): Promise<PDFDocument> {
  return PDFDocument.load(src.bytes, { ignoreEncryption: true })
}

interface Assembled {
  out: PDFDocument
  pdfPageFor: Map<string, PDFPage>
  strategy: ExportStrategy
  cleaned: CleanedPages
}

async function assemble(
  state: ExportState,
  pageIds: string[],
  strategy: ExportStrategy,
  opts: ExportOptions,
  cleanAll: boolean,
): Promise<Assembled> {
  const order = pageIds
    .map((id) => state.pages.find((p) => p.id === id))
    .filter((p): p is Page => !!p)

  const rasterIds = new Set(plugins.rasterizePages?.(state, pageIds) ?? [])
  const pdfPageFor = new Map<string, PDFPage>()
  const cleaned: CleanedPages = { pageIds: new Set(), filled: new Set() }

  if (strategy === 'inplace') {
    const docId = (order[0].source as { docId: string }).docId
    const out = await loadSourceDoc(state.sources[docId])
    const originals = out.getPages()
    const used = new Set<number>()
    const chosen: PDFPage[] = []
    for (const page of order) {
      const idx = (page.source as { pageIndex: number }).pageIndex
      let pdfPage = originals[idx]
      if (!pdfPage) continue
      if (used.has(idx)) {
        const [copy] = await out.copyPages(out, [idx])
        pdfPage = copy
      }
      used.add(idx)
      chosen.push(pdfPage)
      pdfPageFor.set(page.id, pdfPage)
    }
    // Rebuild the page tree in the requested order.
    for (let i = out.getPageCount() - 1; i >= 0; i--) out.removePage(i)
    for (const page of chosen) out.addPage(page)
    applyRotations(order, pdfPageFor)
    return { out, pdfPageFor, strategy, cleaned }
  }

  const out = await PDFDocument.create()
  const loaded = new Map<string, { doc: PDFDocument; filled: Map<number, Set<string>> | null }>()
  const dpi = opts.redactDpi ?? 200
  const copied = order.filter((p) => !rasterIds.has(p.id))

  for (let i = 0; i < order.length; i++) {
    const page = order[i]
    opts.onProgress?.('Assembling pages…', (i / Math.max(1, order.length)) * 0.4)

    if (page.source.kind === 'blank' || rasterIds.has(page.id)) {
      const size = unrotatedSize(page)
      const pdfPage = out.addPage([size.width, size.height])
      pdfPageFor.set(page.id, pdfPage)
      if (rasterIds.has(page.id) && plugins.rasterize) {
        const flattened = await flattenPage(state, page)
        const raster = await plugins.rasterize(state, page, dpi, flattened)
        // A blank page in its place would pass for a finished redaction.
        if (!raster) {
          throw new Error(
            `Page ${i + 1} could not be turned into a picture, so it could not be redacted. Nothing was downloaded.`,
          )
        }
        const img =
          raster.mime === 'image/png'
            ? await out.embedPng(raster.bytes)
            : await out.embedJpg(raster.bytes)
        // The raster already shows the page at its display rotation, so the
        // new page carries no rotation of its own.
        pdfPage.setSize(page.width, page.height)
        pdfPage.drawImage(img, { x: 0, y: 0, width: page.width, height: page.height })
      }
      continue
    }

    const src = state.sources[page.source.docId]
    if (!src) continue
    const docId = page.source.docId
    let source = loaded.get(docId)
    if (!source) {
      const doc = await loadSourceDoc(src)
      const clean = cleanAll || leavesPagesOut(state, docId, copied)
      source = { doc, filled: clean ? cleanSource(state, doc, docId, copied) : null }
      loaded.set(docId, source)
    }
    const [copy] = await out.copyPages(source.doc, [page.source.pageIndex])
    out.addPage(copy)
    pdfPageFor.set(page.id, copy)
    if (source.filled) {
      cleaned.pageIds.add(page.id)
      for (const field of source.filled.get(page.source.pageIndex) ?? []) {
        cleaned.filled.add(`${page.id}\n${field}`)
      }
    }
  }

  applyRotations(copied, pdfPageFor)
  return { out, pdfPageFor, strategy, cleaned }
}

/** Cut every page of a source that is being kept loose from the ones that are not. */
function cleanSource(
  state: ExportState,
  doc: PDFDocument,
  docId: string,
  copied: Page[],
): Map<number, Set<string>> {
  const filled = new Map<number, Set<string>>()
  for (const page of copied) {
    if (page.source.kind !== 'pdf' || page.source.docId !== docId) continue
    const index = page.source.pageIndex
    if (filled.has(index)) continue
    filled.set(
      index,
      scrubPage(doc, index, {
        formValues: state.formValues,
        knownFields: () => new Set((state.formFields[page.id] ?? []).map((f) => f.name)),
      }),
    )
  }
  return filled
}

/**
 * One page as it looks under its redactions: the original, its filled fields,
 * its edited text and whatever was added before a redaction. This is only ever
 * pictured; none of it reaches the download.
 */
function flattenPage(state: ExportState, page: Page): Promise<Uint8Array> {
  const { covered } = splitRedacted(state, page.id)
  const fields = state.formFields[page.id]
  return writePdf(
    {
      ...state,
      pages: [page],
      elements: covered,
      formFields: fields ? { [page.id]: fields } : {},
      decorations: {},
    },
    { pageIds: [page.id], flattenForms: true },
    true,
  )
}

function applyRotations(order: Page[], pdfPageFor: Map<string, PDFPage>): void {
  for (const page of order) {
    const pdfPage = pdfPageFor.get(page.id)
    if (!pdfPage) continue
    try {
      pdfPage.setRotation(degrees(totalRotation(page)))
    } catch {
      // malformed /Rotate on the source page; leave it alone
    }
  }
}

/** Build the export-time drawing context for one page. */
function makeCtx(
  state: ExportState,
  out: PDFDocument,
  page: Page,
  pdfPage: PDFPage,
  rasterised: boolean,
  embedFont: ExportCtx['embedFont'],
  imageCache: Map<string, PDFImage | null>,
  pdfPageFor: Map<string, PDFPage>,
): ExportCtx {
  const size = unrotatedSize(page)
  let viewBox: ViewBox = [0, 0, size.width, size.height]
  try {
    const box = pdfPage.getMediaBox()
    viewBox = [box.x, box.y, box.x + box.width, box.y + box.height]
  } catch {
    // keep the derived box
  }
  // A rasterised page was rebuilt upright, so its drawing space is unrotated.
  const rot = rasterised ? 0 : totalRotation(page)
  const m: Matrix = viewTransform(rasterised ? [0, 0, page.width, page.height] : viewBox, rot)
  const inv = invert(m)

  return {
    out,
    page: pdfPage,
    totalRotation: rot,
    modelPage: page,
    linesById: state.linesById,
    blocksById: state.blocksById,
    embedFont,
    embedImage: async (assetId) => {
      if (imageCache.has(assetId)) return imageCache.get(assetId) ?? null
      const img = plugins.embedImage ? await plugins.embedImage(out, assetId) : null
      imageCache.set(assetId, img)
      return img
    },
    refForPage: (pageId) => pdfPageFor.get(pageId)?.ref,
    toPdf: (x, y) => apply(inv, x, y),
    rectToPdf: (x, y, w, h) => rectToPdfWith(inv, x, y, w, h),
  }
}

/** Write the edited PDF. */
export function buildPdf(state: ExportState, opts: ExportOptions = {}): Promise<Uint8Array> {
  return writePdf(state, opts, false)
}

/** `cleanAll` builds a new file with every page cut down, whatever is left out. */
async function writePdf(
  state: ExportState,
  opts: ExportOptions,
  cleanAll: boolean,
): Promise<Uint8Array> {
  const pageIds = opts.pageIds?.length
    ? opts.pageIds
    : state.pages.map((p) => p.id)
  if (!pageIds.length) throw new Error('No pages to export.')

  const strategy = cleanAll ? 'rebuild' : chooseStrategy(state, pageIds)
  const { out, pdfPageFor, cleaned } = await assemble(state, pageIds, strategy, opts, cleanAll)
  out.registerFontkit(fontkit)

  const resolver = createFontResolver(out, {
    lookupEmbedded: plugins.lookupEmbeddedFont
      ? (key) => plugins.lookupEmbeddedFont!(state, key)
      : undefined,
  })
  const imageCache = new Map<string, PDFImage | null>()
  const rasterIds = new Set(plugins.rasterizePages?.(state, pageIds) ?? [])

  const ctxByPage = new Map<string, ExportCtx>()
  const order = pageIds
    .map((id) => state.pages.find((p) => p.id === id))
    .filter((p): p is Page => !!p)

  for (const page of order) {
    const pdfPage = pdfPageFor.get(page.id)
    if (!pdfPage) continue
    ctxByPage.set(
      page.id,
      makeCtx(
        state,
        out,
        page,
        pdfPage,
        rasterIds.has(page.id),
        resolver.embed,
        imageCache,
        pdfPageFor,
      ),
    )
  }

  if (plugins.applyForms) {
    await plugins.applyForms(
      out,
      state,
      strategy,
      // A pictured page already shows its values, under the black boxes.
      (pageId) => (rasterIds.has(pageId) ? null : (ctxByPage.get(pageId) ?? null)),
      !!opts.flattenForms,
      cleaned,
    )
  }

  // On a pictured page only what sits on top of the redactions is still drawn.
  const pictured = new Set<EditorElement>()
  for (const pageId of rasterIds) {
    const { onTop } = splitRedacted(state, pageId)
    for (const el of state.elements) {
      if (el.pageId === pageId && !onTop.includes(el)) pictured.add(el)
    }
  }

  const byPage = new Map<string, EditorElement[]>()
  for (const el of inDrawOrder(state.elements)) {
    if (pictured.has(el)) continue
    const list = byPage.get(el.pageId)
    if (list) list.push(el)
    else byPage.set(el.pageId, [el])
  }

  for (let i = 0; i < order.length; i++) {
    const page = order[i]
    const ctx = ctxByPage.get(page.id)
    if (!ctx) continue
    opts.onProgress?.('Drawing edits…', 0.4 + (i / Math.max(1, order.length)) * 0.5)
    for (const el of byPage.get(page.id) ?? []) {
      const kind = kindOf(el)
      if (!kind) continue
      try {
        await kind.draw(el, ctx)
      } catch (err) {
        console.warn(`Could not draw ${el.type} element`, err)
      }
    }
    if (plugins.drawDecorations) {
      await plugins.drawDecorations(state, ctx, i, order.length)
    }
  }

  opts.onProgress?.('Writing file…', 0.95)
  // Every file made here says where it came from. Only the producer fields
  // are touched: an in-place export keeps its title, author and the rest.
  out.setProducer('Eight Mile PDF · https://pdf-editor.eightmile.co.uk')
  out.setCreator('Eight Mile PDF')
  let bytes = await out.save()
  if (opts.password?.userPassword && plugins.encrypt) {
    bytes = await plugins.encrypt(bytes, opts.password)
  }
  return bytes
}
