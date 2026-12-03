import { kindOf } from '../../features/registry'
import type { EditorElement, Rect } from '../../types'
import type { ExportState } from './buildPdf'

const overlaps = (a: Rect, b: Rect): boolean => {
  const span = (start: number, size: number) => [Math.min(start, start + size), Math.max(start, start + size)]
  const [al, ar] = span(a.x, a.w)
  const [bl, br] = span(b.x, b.w)
  const [at, ab] = span(a.y, a.h)
  const [bt, bb] = span(b.y, b.h)
  return al < br && bl < ar && at < bb && bt < ab
}

export interface RedactedSplit {
  /** drawn into the page before it is pictured, so the boxes go over it */
  covered: EditorElement[]
  /** drawn over the picture, as it sits on screen */
  onTop: EditorElement[]
}

/**
 * Sort what is on a redacted page into what goes under the black boxes and
 * what stays over them. Elements stack on screen in the order they were added,
 * so anything older than a redaction is beneath it. Edited text is the
 * document's own and always goes under. A note or link cannot be pictured, so
 * one that a later redaction touches is left out altogether.
 */
export function splitRedacted(state: ExportState, pageId: string): RedactedSplit {
  const own = state.elements.filter((el) => el.pageId === pageId)
  const covered: EditorElement[] = []
  const onTop: EditorElement[] = []
  own.forEach((el, i) => {
    const kind = kindOf(el)
    if (!kind || kind.redacts) return
    const later = own.slice(i + 1).filter((other) => kindOf(other)?.redacts)
    if (kind.pageText) covered.push(el)
    else if (!later.length) onTop.push(el)
    else if (!kind.annotation) covered.push(el)
    else {
      const lookup = { linesById: state.linesById, blocksById: state.blocksById }
      const area = kind.bounds?.(el, lookup)
      const hidden = later.some((other) => {
        const box = kindOf(other)?.bounds?.(other, lookup)
        return !area || !box || overlaps(area, box)
      })
      if (!hidden) onTop.push(el)
    }
  })
  return { covered, onTop }
}
