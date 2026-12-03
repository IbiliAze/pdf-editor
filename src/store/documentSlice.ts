import type { StateCreator } from 'zustand'
import { pdfjsLib } from '../lib/pdfjs'
import { createPages } from '../lib/pageModel'
import { extractFormFields } from '../features/forms/extract'
import { extractRawItems, groupIntoBlocks, projectLines } from '../lib/textLayer'
import { unlockRestricted } from '../lib/unlock'
import type { RawItem } from '../lib/textLayer'
import { clearEmbeddedFontCache } from '../features/text-edit/embeddedFonts'
import { clearThumbnailCache } from '../features/pages/Thumbnail'
import { baseName, sid } from '../lib/utils'
import { totalRotation } from '../types'
import type { FormField, Page, SourceDoc } from '../types'
import type { DocumentSlice, EditorStore, PageText } from './types'

/**
 * Raw text items per source page, outside the store: they are large, never
 * rendered, and shared by every page that points at the same source page.
 */
const rawCache = new Map<string, RawItem[]>()

const rawKey = (docId: string, pageIndex: number) => `${docId}:${pageIndex}`

export const clearRawCache = (docId?: string): void => {
  if (!docId) {
    rawCache.clear()
    return
  }
  for (const key of [...rawCache.keys()]) {
    if (key.startsWith(`${docId}:`)) rawCache.delete(key)
  }
}

/** Thrown when a file needs a password we have not been given. */
export class PasswordRequiredError extends Error {
  wrongPassword: boolean
  constructor(wrongPassword: boolean) {
    super(wrongPassword ? 'That password did not work.' : 'This PDF is password protected.')
    this.name = 'PasswordRequiredError'
    this.wrongPassword = wrongPassword
  }
}

const isPasswordException = (err: unknown): { code?: number } | null => {
  const e = err as { name?: string; code?: number }
  return e?.name === 'PasswordException' ? e : null
}

export async function loadSource(
  file: File,
  password?: string,
): Promise<{ source: SourceDoc; pages: Page[] }> {
  let bytes = await file.arrayBuffer()
  let encrypted = false

  if (password) {
    // pdf-lib cannot read an encrypted file, so the bytes kept for export have
    // to be decrypted up front; pdf.js is then given the plain copy too.
    try {
      const { PDFDocument } = await import('@cantoo/pdf-lib')
      const doc = await PDFDocument.load(bytes, { password })
      const saved = await doc.save()
      bytes = saved.buffer.slice(
        saved.byteOffset,
        saved.byteOffset + saved.byteLength,
      ) as ArrayBuffer
      encrypted = true
    } catch {
      throw new PasswordRequiredError(true)
    }
  } else {
    const unlocked = await unlockRestricted(bytes)
    if (unlocked) {
      bytes = unlocked
      encrypted = true
    }
  }

  // pdf.js transfers its buffer to the worker, so hand it a copy and keep the
  // pristine original for pdf-lib at export time.
  let doc
  try {
    doc = await pdfjsLib.getDocument({
      data: new Uint8Array(bytes.slice(0)),
      fontExtraProperties: true,
    }).promise
  } catch (err) {
    const pw = isPasswordException(err)
    if (pw) throw new PasswordRequiredError(pw.code === 2)
    throw err
  }

  const sizes = []
  for (let i = 0; i < doc.numPages; i++) {
    const page = await doc.getPage(i + 1)
    const vp = page.getViewport({ scale: 1 })
    sizes.push({ width: vp.width, height: vp.height, rotate: page.rotate })
  }

  const source: SourceDoc = {
    id: sid('src'),
    name: baseName(file.name),
    bytes,
    pdfjs: doc,
    pageCount: doc.numPages,
    encrypted,
    // XFA forms carry their fields in an XML payload instead of AcroForm
    // widgets, so nothing here can find or fill them.
    xfaOnly: !!doc.isPureXfa,
  }
  return { source, pages: createPages(source.id, sizes) }
}

export const createDocumentSlice: StateCreator<EditorStore, [], [], DocumentSlice> = (
  set,
  get,
) => ({
  sources: {},
  pages: [],
  pageText: {},
  pendingText: {},
  formFields: {},
  fileName: '',
  loading: false,

  openFile: async (file, password) => {
    set({ loading: true })
    try {
      const { source, pages } = await loadSource(file, password)
      // Only tear the old document down once the new one has fully parsed, so
      // a failed open leaves the previous document intact.
      for (const old of Object.values(get().sources)) {
        try {
          old.pdfjs.destroy()
        } catch {
          // already destroyed
        }
      }
      clearRawCache()
      clearEmbeddedFontCache()
      clearThumbnailCache()
      if (source.xfaOnly) {
        set({
          status: {
            type: 'info',
            msg: 'This is an XFA form. Its fields cannot be filled here, but everything else works.',
          },
        })
      }
      set({
        sources: { [source.id]: source },
        pages,
        pageText: {},
        pendingText: {},
        formFields: {},
        fileName: source.name,
        elements: [],
        formValues: {},
        decorations: {},
        past: [],
        future: [],
        selectedIds: [],
        session: null,
        liveDraw: null,
        activePageId: pages[0]?.id ?? null,
      })
    } finally {
      set({ loading: false })
    }
  },

  addSource: async (file, afterPageId, password) => {
    const { source, pages: newPages } = await loadSource(file, password)
    const state = get()
    const at = afterPageId
      ? state.pages.findIndex((p) => p.id === afterPageId) + 1
      : state.pages.length
    const pages = [...state.pages.slice(0, at), ...newPages, ...state.pages.slice(at)]
    set({ sources: { ...state.sources, [source.id]: source } })
    state.commit((s) => ({ ...s, pages }))
    return newPages.length
  },

  ensurePageText: async (pageId) => {
    const state = get()
    if (state.pageText[pageId] || state.pendingText[pageId]) return
    const page = state.pages.find((p) => p.id === pageId)
    if (!page) return
    if (page.source.kind === 'blank') {
      set((s) => ({ pageText: { ...s.pageText, [pageId]: { lines: [], blocks: [] } } }))
      return
    }
    set((s) => ({ pendingText: { ...s.pendingText, [pageId]: true } }))
    try {
      const { text, fields } = await buildPageText(get, page)
      set((s) => ({
        pageText: { ...s.pageText, [pageId]: text },
        formFields: { ...s.formFields, [pageId]: fields },
      }))
    } catch {
      set((s) => ({ pageText: { ...s.pageText, [pageId]: { lines: [], blocks: [] } } }))
    } finally {
      set((s) => {
        const pending = { ...s.pendingText }
        delete pending[pageId]
        return { pendingText: pending }
      })
    }
  },

  ensureAllPageText: async (onProgress) => {
    const pages = get().pages
    for (let i = 0; i < pages.length; i++) {
      await get().ensurePageText(pages[i].id)
      onProgress?.(i + 1, pages.length)
    }
  },

  invalidatePageText: (pageIds) => {
    set((s) => {
      const next = { ...s.pageText }
      for (const id of pageIds) delete next[id]
      return { pageText: next }
    })
  },

  closeDocument: () => {
    for (const src of Object.values(get().sources)) {
      try {
        src.pdfjs.destroy()
      } catch {
        // already destroyed
      }
    }
    clearRawCache()
    clearEmbeddedFontCache()
    clearThumbnailCache()
    set({
      sources: {},
      pages: [],
      pageText: {},
      pendingText: {},
      formFields: {},
      fileName: '',
      elements: [],
      formValues: {},
      decorations: {},
      past: [],
      future: [],
      selectedIds: [],
      session: null,
      liveDraw: null,
      activePageId: null,
    })
  },
})

/** Extract the text and fillable fields of one page at its current rotation. */
async function buildPageText(
  get: () => EditorStore,
  page: Page,
): Promise<{ text: PageText; fields: FormField[] }> {
  const empty = { text: { lines: [], blocks: [] }, fields: [] }
  if (page.source.kind === 'blank') return empty
  const src = get().sources[page.source.docId]
  if (!src) return empty

  const key = rawKey(page.source.docId, page.source.pageIndex)
  let raw = rawCache.get(key)
  const pdfPage = await src.pdfjs.getPage(page.source.pageIndex + 1)
  if (!raw) {
    raw = await extractRawItems(pdfPage)
    rawCache.set(key, raw)
  }
  const vp = pdfPage.getViewport({ scale: 1, rotation: totalRotation(page) })
  const lines = projectLines(raw, vp, page.id)
  const blocks = groupIntoBlocks(lines)
  const fields = await extractFormFields(pdfPage, vp, page.id)
  return { text: { lines, blocks }, fields }
}
