import { pdfjsLib } from '../../lib/pdfjs'
import type { Page } from '../../types'
import type { ExportState } from '../../lib/export/buildPdf'
import type { RedactElement } from './types'

/** Above this many pixels a canvas starts failing on modest devices. */
const MAX_PIXELS = 30_000_000

export interface Raster {
  bytes: Uint8Array
  mime: 'image/png' | 'image/jpeg'
}

/**
 * Picture a page with its redactions painted out.
 *
 * `flattened` holds the page as it looks beneath the boxes. Everything under a
 * black box is destroyed by the picture itself: the output page carries pixels,
 * not content streams, so there is nothing to select, search or parse. The cost
 * is that the rest of the page stops being selectable text.
 */
export async function rasterizePage(
  state: ExportState,
  page: Page,
  dpi: number,
  flattened: Uint8Array,
): Promise<Raster | null> {
  let scale = dpi / 72
  while (page.width * scale * (page.height * scale) > MAX_PIXELS && scale > 1) {
    scale *= 0.75
  }

  // pdf.js takes ownership of the buffer it is given.
  const doc = await pdfjsLib.getDocument({ data: flattened.slice() }).promise
  try {
    const pdfPage = await doc.getPage(1)
    const viewport = pdfPage.getViewport({ scale })
    const canvas = document.createElement('canvas')
    canvas.width = Math.max(1, Math.floor(viewport.width))
    canvas.height = Math.max(1, Math.floor(viewport.height))
    const ctx = canvas.getContext('2d')
    if (!ctx) return null

    ctx.fillStyle = '#ffffff'
    ctx.fillRect(0, 0, canvas.width, canvas.height)
    await pdfPage.render({ canvasContext: ctx, viewport }).promise

    ctx.fillStyle = '#000000'
    for (const el of state.elements) {
      if (el.pageId !== page.id || el.type !== 'redact') continue
      const r = el as RedactElement
      // Rounded outwards: a part-covered pixel would keep a trace of what is under it.
      const left = Math.floor(Math.min(r.x, r.x + r.w) * scale)
      const top = Math.floor(Math.min(r.y, r.y + r.h) * scale)
      const right = Math.ceil(Math.max(r.x, r.x + r.w) * scale)
      const bottom = Math.ceil(Math.max(r.y, r.y + r.h) * scale)
      ctx.fillRect(left, top, right - left, bottom - top)
    }

    const blob = await new Promise<Blob | null>((resolve) =>
      canvas.toBlob(resolve, 'image/jpeg', 0.92),
    )
    if (!blob) return null
    return { bytes: new Uint8Array(await blob.arrayBuffer()), mime: 'image/jpeg' }
  } finally {
    await doc.destroy()
  }
}

/** Page ids that carry at least one redaction. */
export function redactedPageIds(state: ExportState, pageIds: string[]): string[] {
  const wanted = new Set(pageIds)
  const hit = new Set<string>()
  for (const el of state.elements) {
    if (el.type === 'redact' && wanted.has(el.pageId)) hit.add(el.pageId)
  }
  return [...hit]
}
