/**
 * Content that was redacted, or belongs to a page left out of a download, must
 * not be anywhere in the written bytes. Each case plants a marker word and
 * searches the whole output for it, compressed streams included.
 */
import { inflateSync } from 'node:zlib'
import { beforeEach, describe, expect, it } from 'vitest'
import {
  PDFDocument,
  PDFName,
  PDFString,
  StandardFonts,
} from 'pdf-lib'
import type { PDFFont, PDFPage, PDFRef } from 'pdf-lib'
import '../../features'
import { buildPdf, registerExportPlugin } from '../export/buildPdf'
import type { ExportState } from '../export/buildPdf'
import { createPages } from '../pageModel'
import { unlockRestricted } from '../unlock'
import type { EditorElement, FormField, FormValue, Line, Page } from '../../types'

const PIXEL = Uint8Array.from(
  atob(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
  ),
  (c) => c.charCodeAt(0),
)

/** What the rasteriser was asked to turn into pixels. */
let pictured: Uint8Array[] = []

beforeEach(() => {
  pictured = []
  // Node has no canvas, so the picture is a single pixel; what matters is
  // what is handed over to be pictured and what ends up in the file.
  registerExportPlugin({
    rasterize: async (...args: unknown[]) => {
      if (args[3] instanceof Uint8Array) pictured.push(args[3])
      return { bytes: PIXEL, mime: 'image/png' as const }
    },
  })
})

/** The file as text, with every compressed stream inflated alongside. */
function everything(bytes: Uint8Array): string {
  const raw = Buffer.from(bytes)
  let all = raw.toString('latin1')
  let i = 0
  while ((i = raw.indexOf('stream', i)) >= 0) {
    let start = i + 6
    if (raw[start] === 13) start++
    if (raw[start] === 10) start++
    const end = raw.indexOf('endstream', start)
    if (end < 0) break
    try {
      all += inflateSync(raw.subarray(start, end)).toString('latin1')
    } catch {
      // not compressed, so already covered by the raw text
    }
    i = end + 9
  }
  return all
}

/** True if the word is anywhere: plain, hex, or UTF-16 hex. */
function contains(bytes: Uint8Array, word: string): boolean {
  const hay = everything(bytes)
  const lower = hay.toLowerCase()
  const hex = Buffer.from(word, 'latin1').toString('hex')
  const utf16 = [...word].map((c) => c.charCodeAt(0).toString(16).padStart(4, '0')).join('')
  return hay.includes(word) || lower.includes(hex) || lower.includes(utf16)
}

interface Fixture {
  doc: PDFDocument
  font: PDFFont
  pages: PDFPage[]
}

/** Page 1 is public; page 2 carries SECRETWORD and is the one withheld. */
async function fixture(): Promise<Fixture> {
  const doc = await PDFDocument.create()
  const font = await doc.embedFont(StandardFonts.Helvetica)
  const pages = [doc.addPage([600, 800]), doc.addPage([600, 800])]
  pages[0].drawText('PUBLICWORD', { x: 50, y: 700, size: 14, font })
  pages[1].drawText('SECRETWORD', { x: 50, y: 700, size: 14, font })
  return { doc, font, pages }
}

async function stateFor(doc: PDFDocument, extra: Partial<ExportState> = {}): Promise<ExportState> {
  const saved = await doc.save({ useObjectStreams: false, updateFieldAppearances: false })
  const count = doc.getPageCount()
  const pages: Page[] = createPages(
    's',
    Array.from({ length: count }, () => ({ width: 600, height: 800, rotate: 0 })),
  ).map((p, i) => ({ ...p, id: `p${i + 1}` }))
  return {
    sources: {
      s: {
        id: 's',
        name: 'doc',
        bytes: saved.slice().buffer as ArrayBuffer,
        pdfjs: null as never,
        pageCount: count,
        encrypted: false,
      },
    },
    pages,
    elements: [],
    linesById: {},
    blocksById: {},
    formFields: {},
    formValues: {},
    decorations: {},
    fileName: 'doc',
    ...extra,
  }
}

const el = (value: object) => value as EditorElement
const redact = (pageId = 'p2', y = 80) =>
  el({ id: 900, type: 'redact', pageId, x: 40, y, w: 300, h: 30 })

const annotate = (doc: PDFDocument, page: PDFPage, value: Record<string, unknown>): PDFRef => {
  const ref = doc.context.register(doc.context.obj({ Type: 'Annot', ...value } as never))
  page.node.addAnnot(ref)
  return ref
}

const field = (over: Partial<FormField>): FormField => ({
  id: 'f',
  pageId: 'p1',
  name: 'f',
  type: 'text',
  rect: { x: 50, y: 200, w: 200, h: 20 },
  defaultValue: '',
  readOnly: false,
  multiline: false,
  ...over,
})

const pageObjects = async (bytes: Uint8Array) => {
  const out = await PDFDocument.load(bytes)
  return out.context
    .enumerateIndirectObjects()
    .filter(([, o]) => /\/Type \/Page\b(?!s)/.test(o.toString())).length
}

describe('redaction leaves nothing of the redacted page behind', () => {
  it('removes the page’s own text', async () => {
    const { doc } = await fixture()
    const out = await buildPdf(await stateFor(doc, { elements: [redact()] }))
    expect(contains(out, 'SECRETWORD')).toBe(false)
    expect(contains(out, 'PUBLICWORD')).toBe(true)
  })

  it('does not follow a link destination into the redacted page', async () => {
    const { doc, pages } = await fixture()
    annotate(doc, pages[0], { Subtype: 'Link', Rect: [0, 0, 50, 20], Dest: [pages[1].ref, 'Fit'] })
    const out = await buildPdf(await stateFor(doc, { elements: [redact()] }))
    expect(contains(out, 'SECRETWORD')).toBe(false)
    expect(await pageObjects(out)).toBe(2)
  })

  it('does not follow a go-to action into the redacted page', async () => {
    const { doc, pages } = await fixture()
    annotate(doc, pages[0], {
      Subtype: 'Link',
      Rect: [0, 0, 50, 20],
      A: { Type: 'Action', S: 'GoTo', D: [pages[1].ref, 'Fit'] },
    })
    const out = await buildPdf(await stateFor(doc, { elements: [redact()] }))
    expect(contains(out, 'SECRETWORD')).toBe(false)
  })

  it('keeps web links on the other pages', async () => {
    const { doc, pages } = await fixture()
    annotate(doc, pages[0], {
      Subtype: 'Link',
      Rect: [0, 0, 50, 20],
      A: { Type: 'Action', S: 'URI', URI: PDFString.of('https://example.com/KEPTLINK') },
    })
    const out = await buildPdf(await stateFor(doc, { elements: [redact()] }))
    expect(contains(out, 'KEPTLINK')).toBe(true)
  })

  it('does not reach it through a form field shared between pages', async () => {
    const { doc, pages } = await fixture()
    const parent = doc.context.obj({ FT: 'Tx', T: PDFString.of('shared') })
    const parentRef = doc.context.register(parent)
    const kids = pages.map((page) =>
      annotate(doc, page, { Subtype: 'Widget', Rect: [50, 50, 250, 70], Parent: parentRef, P: page.ref }),
    )
    parent.set(PDFName.of('Kids'), doc.context.obj(kids))
    doc.catalog.set(PDFName.of('AcroForm'), doc.context.obj({ Fields: [parentRef] }))
    const out = await buildPdf(await stateFor(doc, { elements: [redact()] }))
    expect(contains(out, 'SECRETWORD')).toBe(false)
  })

  it('does not reach it through a reply to a comment on that page', async () => {
    const { doc, pages } = await fixture()
    const note = annotate(doc, pages[1], {
      Subtype: 'Text',
      Rect: [0, 0, 20, 20],
      Contents: PDFString.of('NOTESECRET'),
      P: pages[1].ref,
    })
    annotate(doc, pages[0], {
      Subtype: 'Text',
      Rect: [0, 0, 20, 20],
      Contents: PDFString.of('REPLYWORD'),
      IRT: note,
    })
    const out = await buildPdf(await stateFor(doc, { elements: [redact()] }))
    expect(contains(out, 'NOTESECRET')).toBe(false)
    expect(contains(out, 'SECRETWORD')).toBe(false)
    expect(contains(out, 'REPLYWORD')).toBe(true)
  })

  it('drops resources the other pages share but never use', async () => {
    const { doc, pages } = await fixture()
    const hidden = doc.context.register(
      doc.context.flateStream('BT (XOBJSECRET) Tj ET', {
        Type: 'XObject',
        Subtype: 'Form',
        BBox: [0, 0, 10, 10],
        Resources: {},
      }),
    )
    // One resource dictionary for both pages; only page 2 draws the form.
    const shared = pages[0].node.Resources()!
    const own = pages[1].node.Resources()!
    for (const [key, value] of own.entries()) {
      if (key === PDFName.of('Font')) {
        for (const [name, ref] of (own.lookup(key) as typeof own).entries()) {
          ;(shared.lookup(key) as typeof own).set(name, ref)
        }
      } else shared.set(key, value)
    }
    shared.set(PDFName.of('XObject'), doc.context.obj({ Hidden: hidden }))
    const sharedRef = doc.context.register(shared)
    for (const page of pages) page.node.set(PDFName.of('Resources'), sharedRef)
    pages[1].node.addContentStream(doc.context.register(doc.context.flateStream('/Hidden Do')))
    const out = await buildPdf(await stateFor(doc, { elements: [redact()] }))
    expect(contains(out, 'XOBJSECRET')).toBe(false)
    expect(contains(out, 'PUBLICWORD')).toBe(true)
  })

  it('drops thumbnails and private application data from the other pages', async () => {
    const { doc, pages } = await fixture()
    const stream = (word: string) => doc.context.register(doc.context.flateStream(word))
    pages[0].node.set(PDFName.of('Thumb'), stream('THUMBSECRET'))
    pages[0].node.set(PDFName.of('Metadata'), stream('XMPSECRET'))
    pages[0].node.set(
      PDFName.of('PieceInfo'),
      doc.context.obj({ App: { Private: stream('PIECESECRET') } }),
    )
    const out = await buildPdf(await stateFor(doc, { elements: [redact()] }))
    for (const word of ['THUMBSECRET', 'XMPSECRET', 'PIECESECRET']) {
      expect(contains(out, word), word).toBe(false)
    }
  })

  it('removes files attached as comments', async () => {
    const { doc, pages } = await fixture()
    const file = doc.context.register(doc.context.flateStream('ATTACHSECRET'))
    annotate(doc, pages[0], {
      Subtype: 'FileAttachment',
      Rect: [0, 0, 20, 20],
      FS: { Type: 'Filespec', F: PDFString.of('a.txt'), EF: { F: file } },
    })
    const out = await buildPdf(await stateFor(doc, { elements: [redact()] }))
    expect(contains(out, 'ATTACHSECRET')).toBe(false)
  })

  it('carries over no document-level data', async () => {
    const { doc, pages } = await fixture()
    const stream = (word: string) => doc.context.register(doc.context.flateStream(word))
    doc.setTitle('TITLESECRET')
    await doc.attach(new TextEncoder().encode('EMBEDSECRET'), 'e.txt')
    doc.catalog.set(PDFName.of('Metadata'), stream('CATXMPSECRET'))
    doc.catalog.set(
      PDFName.of('Outlines'),
      doc.context.register(
        doc.context.obj({
          Type: 'Outlines',
          First: doc.context.register(
            doc.context.obj({ Title: PDFString.of('OUTLINESECRET'), Dest: [pages[1].ref, 'Fit'] }),
          ),
        }),
      ),
    )
    doc.catalog.set(PDFName.of('Dests'), doc.context.obj({ DESTSECRET: [pages[1].ref, 'Fit'] }))
    doc.catalog.set(
      PDFName.of('StructTreeRoot'),
      doc.context.register(doc.context.obj({ ActualText: PDFString.of('TAGSECRET') })),
    )
    doc.catalog.set(PDFName.of('AcroForm'), doc.context.obj({ Fields: [], XFA: stream('XFASECRET') }))
    const out = await buildPdf(await stateFor(doc, { elements: [redact()] }))
    for (const word of [
      'TITLESECRET',
      'EMBEDSECRET',
      'CATXMPSECRET',
      'OUTLINESECRET',
      'DESTSECRET',
      'TAGSECRET',
      'XFASECRET',
    ]) {
      expect(contains(out, word), word).toBe(false)
    }
  })

  it('never writes a form value back onto the redacted page as text', async () => {
    const { doc, pages } = await fixture()
    const form = doc.getForm()
    const a = form.createTextField('a')
    a.addToPage(pages[0], { x: 50, y: 580, width: 200, height: 20 })
    const b = form.createTextField('b')
    b.setText('FORMSECRET')
    b.addToPage(pages[1], { x: 50, y: 580, width: 200, height: 20 })
    const formValues: Record<string, FormValue> = { a: 'TYPEDWORD', b: 'NEWSECRET' }
    const state = await stateFor(doc, {
      elements: [redact('p2', 195)],
      formFields: { p1: [field({ name: 'a' })], p2: [field({ pageId: 'p2', name: 'b', defaultValue: 'FORMSECRET' })] },
      formValues,
    })
    const out = await buildPdf(state, { flattenForms: true })
    expect(contains(out, 'FORMSECRET')).toBe(false)
    expect(contains(out, 'NEWSECRET')).toBe(false)
    expect(contains(out, 'TYPEDWORD')).toBe(true)
    // The value is part of the picture, where the black box covers it.
    expect(pictured).toHaveLength(1)
    expect(contains(pictured[0], 'NEWSECRET')).toBe(true)
  })

  it('keeps what was already filled in on the other pages', async () => {
    const { doc, pages } = await fixture()
    const kept = doc.getForm().createTextField('kept')
    kept.setText('PREFILLED')
    kept.addToPage(pages[0], { x: 50, y: 580, width: 200, height: 20 })
    const out = await buildPdf(await stateFor(doc, { elements: [redact()] }))
    expect(contains(out, 'PREFILLED')).toBe(true)
  })

  it('pictures edited lines instead of writing them over the black box', async () => {
    const { doc } = await fixture()
    const line = {
      id: 'l',
      pageId: 'p2',
      text: 'SECRETWORD',
      spans: [],
      x: 50,
      width: 100,
      top: 88,
      height: 16,
      baseline: 100,
      fontHeight: 14,
      angle: 0,
      font: { family: 'Helvetica', bold: false, italic: false },
      fontName: '',
      pdfX: 50,
      pdfBaseline: 700,
      pdfAngle: 0,
    } as Line
    const edit = el({
      id: 1,
      type: 'edit',
      pageId: 'p2',
      lineId: 'l',
      text: 'EDITEDSECRET',
      bg: '#ffffff',
      color: '#000000',
    })
    const out = await buildPdf(
      await stateFor(doc, { elements: [edit, redact()], linesById: { l: line } }),
    )
    expect(contains(out, 'EDITEDSECRET')).toBe(false)
    expect(contains(pictured[0], 'EDITEDSECRET')).toBe(true)
  })

  const box = (id: number, text: string, y: number) =>
    el({
      id,
      type: 'text',
      pageId: 'p2',
      x: 50,
      y,
      w: 200,
      text,
      size: 12,
      color: '#000000',
      font: { family: 'Helvetica', bold: false, italic: false },
    })

  it('covers what was added before the redaction and keeps what was added after', async () => {
    const { doc } = await fixture()
    const out = await buildPdf(
      await stateFor(doc, { elements: [box(1, 'UNDERSECRET', 85), redact(), box(2, 'LABELWORD', 85)] }),
    )
    expect(contains(out, 'UNDERSECRET')).toBe(false)
    expect(contains(out, 'LABELWORD')).toBe(true)
  })

  it('removes a note or link that a later redaction covers', async () => {
    const { doc } = await fixture()
    const note = el({ id: 1, type: 'note', pageId: 'p2', x: 60, y: 85, text: 'COVEREDNOTE', color: '#fde047' })
    const link = el({
      id: 2,
      type: 'link',
      pageId: 'p2',
      x: 60,
      y: 85,
      w: 50,
      h: 10,
      target: { kind: 'url', url: 'https://example.com/COVEREDLINK' },
    })
    const clear = el({ id: 3, type: 'note', pageId: 'p2', x: 500, y: 700, text: 'CLEARNOTE', color: '#fde047' })
    const out = await buildPdf(await stateFor(doc, { elements: [note, link, clear, redact()] }))
    expect(contains(out, 'COVEREDNOTE')).toBe(false)
    expect(contains(out, 'COVEREDLINK')).toBe(false)
    expect(contains(out, 'CLEARNOTE')).toBe(true)
  })

  it('applies the same care to a blank page', async () => {
    const { doc } = await fixture()
    const state = await stateFor(doc)
    state.pages = [
      state.pages[0],
      { ...state.pages[1], source: { kind: 'blank' } },
    ]
    state.elements = [box(1, 'BLANKSECRET', 85), redact()]
    const out = await buildPdf(state)
    expect(contains(out, 'BLANKSECRET')).toBe(false)
    expect(contains(out, 'SECRETWORD')).toBe(false)
  })

  it('fails the download rather than writing a blank page when no picture can be made', async () => {
    registerExportPlugin({ rasterize: async () => null })
    const { doc } = await fixture()
    await expect(buildPdf(await stateFor(doc, { elements: [redact()] }))).rejects.toThrow(/redact/i)
  })
})

describe('pages left out of a download are left out of the file', () => {
  it('when a page was deleted', async () => {
    const { doc } = await fixture()
    const state = await stateFor(doc)
    state.pages = [state.pages[0]]
    const out = await buildPdf(state)
    expect(contains(out, 'SECRETWORD')).toBe(false)
    expect(contains(out, 'PUBLICWORD')).toBe(true)
  })

  it('when pages are extracted, links and bookmarks into the rest included', async () => {
    const { doc, pages } = await fixture()
    annotate(doc, pages[0], { Subtype: 'Link', Rect: [0, 0, 50, 20], Dest: [pages[1].ref, 'Fit'] })
    const out = await buildPdf(await stateFor(doc), { pageIds: ['p1'] })
    expect(contains(out, 'SECRETWORD')).toBe(false)
    expect(await pageObjects(out)).toBe(1)
  })

  it('and so are their form values', async () => {
    const { doc, pages } = await fixture()
    const gone = doc.getForm().createTextField('gone')
    gone.setText('GONESECRET')
    gone.addToPage(pages[1], { x: 50, y: 580, width: 200, height: 20 })
    const out = await buildPdf(await stateFor(doc), { pageIds: ['p1'] })
    expect(contains(out, 'GONESECRET')).toBe(false)
  })
})

describe('a file that is encrypted only to restrict it', () => {
  const restricted = async (userPassword: string) => {
    const { PDFDocument: Locking, StandardFonts: Fonts } = await import('@cantoo/pdf-lib')
    const doc = await Locking.create()
    const font = await doc.embedFont(Fonts.Helvetica)
    for (const word of ['PUBLICWORD', 'SECRETWORD']) {
      doc.addPage([600, 800]).drawText(word, { x: 50, y: 700, size: 14, font })
    }
    doc.encrypt({ ownerPassword: 'owner', userPassword })
    return (await doc.save()).slice().buffer as ArrayBuffer
  }

  it('is decrypted on opening, so it can be redacted and its pages copied', async () => {
    const unlocked = await unlockRestricted(await restricted(''))
    expect(unlocked).not.toBeNull()
    const { doc } = await fixture()
    const state = await stateFor(doc, { elements: [redact()] })
    state.sources.s.bytes = unlocked!
    const out = await buildPdf(state)
    expect(contains(out, 'PUBLICWORD')).toBe(true)
    expect(contains(out, 'SECRETWORD')).toBe(false)
  })

  it('is left alone when it needs a password, or is not encrypted', async () => {
    expect(await unlockRestricted(await restricted('secret'))).toBeNull()
    const { doc } = await fixture()
    expect(await unlockRestricted((await doc.save()).slice().buffer as ArrayBuffer)).toBeNull()
  })
})
