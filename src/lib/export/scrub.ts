/**
 * Cut the pages of a source document loose from everything that is being left
 * out of a download, before they are copied into the new file.
 *
 * pdf-lib copies a page with everything it can reach, and a page can reach
 * others: through a link, a comment thread, a form field shared between pages,
 * or a resource dictionary the whole file shares. So each page that is kept is
 * cut down to what it needs to look the same, on an allow list: anything not
 * named here is not carried over.
 */
import {
  PDFArray,
  PDFBool,
  PDFContentStream,
  PDFDict,
  PDFName,
  PDFNumber,
  PDFRawStream,
  PDFRef,
  PDFStream,
  PDFString,
  PDFHexString,
  concatTransformationMatrix,
  decodePDFRawStream,
  drawObject,
  popGraphicsState,
  pushGraphicsState,
} from 'pdf-lib'
import type { PDFDocument, PDFObject, PDFPage } from 'pdf-lib'
import type { FormValue } from '../../types'

export interface ScrubOptions {
  /** what the visitor typed or ticked, by field name */
  formValues: Record<string, FormValue>
  /** field names the editor read on each source page, so it can redraw them */
  knownFields: (pageIndex: number) => Set<string>
}

const name = (n: string) => PDFName.of(n)

const PAGE_KEYS = [
  'Type',
  'Parent',
  'Resources',
  'Contents',
  'Annots',
  'MediaBox',
  'CropBox',
  'BleedBox',
  'TrimBox',
  'ArtBox',
  'Rotate',
  'UserUnit',
  'Group',
]

/** Comments that are part of how a page looks or reads. */
const MARKUP = new Set([
  'Text',
  'FreeText',
  'Line',
  'Square',
  'Circle',
  'Polygon',
  'PolyLine',
  'Highlight',
  'Underline',
  'Squiggly',
  'StrikeOut',
  'Stamp',
  'Caret',
  'Ink',
])

/** Nothing in this list can point at a page, a parent or an attached file. */
const MARKUP_KEYS = [
  'Type',
  'Subtype',
  'Rect',
  'Contents',
  'RC',
  'NM',
  'M',
  'CreationDate',
  'F',
  'AP',
  'AS',
  'Border',
  'BS',
  'BE',
  'C',
  'IC',
  'T',
  'Subj',
  'CA',
  'ca',
  'Name',
  'DA',
  'DS',
  'Q',
  'RD',
  'IT',
  'QuadPoints',
  'Vertices',
  'InkList',
  'L',
  'LE',
  'LL',
  'LLE',
  'LLO',
  'Cap',
  'CP',
  'CO',
  'Sy',
  'Open',
  'State',
  'StateModel',
]

const LINK_KEYS = ['Type', 'Subtype', 'Rect', 'Border', 'BS', 'C', 'F', 'H', 'QuadPoints']

/** What a form or image may carry that is not part of what it shows. */
const PRIVATE_KEYS = [
  'PieceInfo',
  'Metadata',
  'OPI',
  'Ref',
  'Alternates',
  'StructParent',
  'StructParents',
]

const HIDDEN_OR_NO_VIEW = 2 | 32
const PUSH_BUTTON = 1 << 16

const unreadable = () =>
  new Error(
    'Part of this PDF could not be read, so it cannot be cleaned safely. Nothing was downloaded.',
  )

function decode(stream: PDFObject | undefined): string {
  try {
    if (stream instanceof PDFRawStream) {
      return latin1(decodePDFRawStream(stream).decode())
    }
    if (stream instanceof PDFContentStream) return latin1(stream.getUnencodedContents())
  } catch {
    throw unreadable()
  }
  throw unreadable()
}

function latin1(bytes: Uint8Array): string {
  let out = ''
  for (let i = 0; i < bytes.length; i += 0x8000) {
    out += String.fromCharCode(...bytes.subarray(i, i + 0x8000))
  }
  return out
}

/**
 * Every name a content stream mentions. Deliberately generous: a name inside a
 * string keeps a resource that could have gone, never the other way round.
 */
function namesIn(content: string, into: Set<string>): void {
  // eslint-disable-next-line no-control-regex
  for (const match of content.matchAll(/\/([^\x00\t\n\f\r ()<>[\]{}/%]*)/g)) {
    into.add(match[1].replace(/#([0-9a-fA-F]{2})/g, (_, h) => String.fromCharCode(parseInt(h, 16))))
  }
}

const dictOf = (value: PDFObject | undefined, doc: PDFDocument): PDFDict | undefined => {
  const found = doc.context.lookup(value)
  if (found instanceof PDFDict) return found
  if (found instanceof PDFStream) return found.dict
  return undefined
}

const nameOf = (dict: PDFDict, key: string): string | undefined => {
  const value = dict.lookup(name(key))
  return value instanceof PDFName ? value.decodeText() : undefined
}

const textOf = (dict: PDFDict, key: string): string | undefined => {
  const value = dict.lookup(name(key))
  return value instanceof PDFString || value instanceof PDFHexString
    ? value.decodeText()
    : undefined
}

const numberOf = (value: PDFObject | undefined): number =>
  value instanceof PDFNumber ? value.asNumber() : 0

const entry = (dict: PDFDict, key: string): PDFObject | undefined =>
  dict.entries().find(([k]) => k.decodeText() === key)?.[1]

/** A field's attribute, looked for up the field tree. */
function inherited(widget: PDFDict, key: string): PDFObject | undefined {
  let node: PDFDict | undefined = widget
  for (let depth = 0; node && depth < 32; depth++) {
    const value = node.lookup(name(key))
    if (value) return value
    node = node.lookupMaybe(name('Parent'), PDFDict)
  }
  return undefined
}

function fieldName(widget: PDFDict): string {
  const parts: string[] = []
  let node: PDFDict | undefined = widget
  for (let depth = 0; node && depth < 32; depth++) {
    const part = textOf(node, 'T')
    if (part != null) parts.unshift(part)
    node = node.lookupMaybe(name('Parent'), PDFDict)
  }
  return parts.join('.')
}

class Pruner {
  private seen = new Set<PDFObject>()

  constructor(private doc: PDFDocument) {}

  /** A copy of a resource dictionary holding only what `contents` mention. */
  resources(source: PDFDict | undefined, contents: string[]): PDFDict {
    const { context } = this.doc
    const used = new Set<string>()
    for (const content of contents) namesIn(content, used)

    // Forms and Type 3 fonts without resources of their own borrow these.
    const xobjects = source?.lookupMaybe(name('XObject'), PDFDict)
    const fonts = source?.lookupMaybe(name('Font'), PDFDict)
    const borrowed = new Set<PDFObject>()
    for (let size = -1; size !== used.size; ) {
      size = used.size
      for (const mentioned of [...used]) {
        const form = xobjects && context.lookup(entry(xobjects, mentioned))
        if (form instanceof PDFStream && !borrowed.has(form)) {
          if (nameOf(form.dict, 'Subtype') === 'Form' && !form.dict.get(name('Resources'))) {
            borrowed.add(form)
            namesIn(decode(form), used)
          }
        }
        const font = fonts && dictOf(entry(fonts, mentioned), this.doc)
        if (font && !borrowed.has(font) && !font.get(name('Resources'))) {
          borrowed.add(font)
          for (const proc of this.charProcs(font)) namesIn(proc, used)
        }
      }
    }

    const out = context.obj({})
    for (const [key, value] of source?.entries() ?? []) {
      const category = key.decodeText()
      if (category === 'ProcSet' || category === 'ColorSpace') out.set(key, value)
    }
    for (const category of ['Font', 'XObject', 'ExtGState', 'Pattern', 'Shading', 'Properties']) {
      const from = source?.lookupMaybe(name(category), PDFDict)
      const kept = context.obj({})
      for (const [key, value] of from?.entries() ?? []) {
        if (!used.has(key.decodeText())) continue
        kept.set(key, value)
        this.within(category, value)
      }
      out.set(name(category), kept)
    }
    return out
  }

  private charProcs(font: PDFDict): string[] {
    const procs = font.lookupMaybe(name('CharProcs'), PDFDict)
    return (procs?.values() ?? []).map((v) => decode(this.doc.context.lookup(v)))
  }

  /** A form, pattern or appearance carries resources of its own. */
  form(value: PDFObject | undefined): void {
    const stream = this.doc.context.lookup(value)
    if (!(stream instanceof PDFStream) || this.seen.has(stream)) return
    this.seen.add(stream)
    for (const key of PRIVATE_KEYS) stream.dict.delete(name(key))
    const own = stream.dict.lookupMaybe(name('Resources'), PDFDict)
    if (own) stream.dict.set(name('Resources'), this.resources(own, [decode(stream)]))
  }

  private within(category: string, value: PDFObject): void {
    if (category === 'XObject' || category === 'Pattern') {
      this.form(value)
      return
    }
    const dict = dictOf(value, this.doc)
    if (!dict) return
    if (category === 'ExtGState') {
      const mask = dict.lookup(name('SMask'))
      if (mask instanceof PDFDict) this.form(mask.get(name('G')))
    } else if (category === 'Font' && nameOf(dict, 'Subtype') === 'Type3' && !this.seen.has(dict)) {
      this.seen.add(dict)
      const own = dict.lookupMaybe(name('Resources'), PDFDict)
      if (own) dict.set(name('Resources'), this.resources(own, this.charProcs(dict)))
    }
  }

  appearances(annotation: PDFDict): void {
    const ap = annotation.lookupMaybe(name('AP'), PDFDict)
    for (const value of ap?.values() ?? []) {
      const found = this.doc.context.lookup(value)
      if (found instanceof PDFStream) this.form(value)
      else if (found instanceof PDFDict) for (const state of found.values()) this.form(state)
    }
  }
}

const only = (doc: PDFDocument, from: PDFDict, keys: string[]): PDFDict => {
  const out = doc.context.obj({})
  for (const key of keys) {
    const value = from.get(name(key))
    if (value) out.set(name(key), value)
  }
  return out
}

/** Paint a widget's appearance into the page where the widget sat. */
function stamp(doc: PDFDocument, page: PDFPage, widget: PDFDict, ref: PDFObject): boolean {
  const stream = doc.context.lookup(ref)
  if (!(ref instanceof PDFRef) || !(stream instanceof PDFStream)) return false
  const rect = widget.lookupMaybe(name('Rect'), PDFArray)
  const box = stream.dict.lookupMaybe(name('BBox'), PDFArray)
  if (!rect || !box) return false
  const numbers = (a: PDFArray) => Array.from({ length: a.size() }, (_, i) => numberOf(a.lookup(i)))
  const [x1, y1, x2, y2] = numbers(rect)
  const [bx1, by1, bx2, by2] = numbers(box)
  const matrix = stream.dict.lookupMaybe(name('Matrix'), PDFArray)
  const [a, b, c, d, e, f] = matrix ? numbers(matrix) : [1, 0, 0, 1, 0, 0]
  const corners = [
    [bx1, by1],
    [bx2, by1],
    [bx1, by2],
    [bx2, by2],
  ].map(([x, y]) => [a * x + c * y + e, b * x + d * y + f])
  const xs = corners.map((p) => p[0])
  const ys = corners.map((p) => p[1])
  const width = Math.max(...xs) - Math.min(...xs)
  const height = Math.max(...ys) - Math.min(...ys)
  if (!width || !height) return false
  const sx = Math.abs(x2 - x1) / width
  const sy = Math.abs(y2 - y1) / height

  stream.dict.set(name('Type'), name('XObject'))
  stream.dict.set(name('Subtype'), name('Form'))
  const key = page.node.newXObject('Filled', ref)
  page.pushOperators(
    pushGraphicsState(),
    concatTransformationMatrix(
      sx,
      0,
      0,
      sy,
      Math.min(x1, x2) - Math.min(...xs) * sx,
      Math.min(y1, y2) - Math.min(...ys) * sy,
    ),
    drawObject(key),
    popGraphicsState(),
  )
  return true
}

/**
 * Turn a form widget into ink. Returns the field's name when the page now
 * shows its value, so it must not be drawn a second time.
 */
function bake(
  doc: PDFDocument,
  page: PDFPage,
  widget: PDFDict,
  pruner: Pruner,
  needsAppearances: boolean,
  known: Set<string>,
  values: Record<string, FormValue>,
): string | null {
  if (numberOf(widget.lookup(name('F'))) & HIDDEN_OR_NO_VIEW) return null
  const field = fieldName(widget)
  const type = inherited(widget, 'FT')
  const kind = type instanceof PDFName ? type.decodeText() : ''
  const flags = numberOf(inherited(widget, 'Ff'))
  const normal = widget.lookupMaybe(name('AP'), PDFDict)?.get(name('N'))
  const resolved = doc.context.lookup(normal)
  pruner.appearances(widget)

  if (resolved instanceof PDFDict) {
    // Check boxes and radio buttons keep one drawing per state.
    const on = resolved.keys().find((k) => k.decodeText() !== 'Off')
    let state = nameOf(widget, 'AS') ?? 'Off'
    if (kind === 'Btn' && !(flags & PUSH_BUTTON) && field in values) {
      const value = values[field]
      state = on && (value === true || value === on.decodeText()) ? on.decodeText() : 'Off'
    }
    const drawing = entry(resolved, state)
    if (drawing) stamp(doc, page, widget, drawing)
    return field
  }

  const editable = kind === 'Tx' || kind === 'Ch'
  if (editable && (field in values || (needsAppearances && known.has(field)))) return null
  return normal && stamp(doc, page, widget, normal) ? field : null
}

/**
 * Clean one page of a source document. Returns the names of the form fields
 * whose value is now part of the page.
 */
export function scrubPage(doc: PDFDocument, pageIndex: number, opts: ScrubOptions): Set<string> {
  const page = doc.getPage(pageIndex)
  const { node } = page
  const { context } = doc
  const pruner = new Pruner(doc)

  const contents = node.Contents()
  const streams =
    contents instanceof PDFArray
      ? Array.from({ length: contents.size() }, (_, i) => contents.lookup(i))
      : contents
        ? [contents]
        : []
  // The streams run on from one another, so they are read as one.
  const text = streams.map((s) => decode(s)).join('\n')
  const resources = pruner.resources(node.Resources(), [text])

  const annotations = node.Annots()
  const found = annotations
    ? Array.from({ length: annotations.size() }, (_, i) =>
        annotations.lookupMaybe(i, PDFDict),
      ).filter((a): a is PDFDict => !!a)
    : []

  for (const [key] of node.entries()) {
    if (!PAGE_KEYS.includes(key.decodeText())) node.delete(key)
  }
  node.set(name('Resources'), resources)

  const kept = context.obj([]) as PDFArray
  node.set(name('Annots'), kept)

  const acroForm = doc.catalog.lookupMaybe(name('AcroForm'), PDFDict)
  const needsAppearances = acroForm?.lookup(name('NeedAppearances')) === PDFBool.True
  const known = opts.knownFields(pageIndex)
  const baked = new Set<string>()

  for (const annotation of found) {
    const subtype = nameOf(annotation, 'Subtype') ?? ''
    if (subtype === 'Widget') {
      const done = bake(doc, page, annotation, pruner, needsAppearances, known, opts.formValues)
      if (done != null) baked.add(done)
    } else if (subtype === 'Link') {
      // Only web links survive: a link into the document would drag a copy of
      // its target page into the file, and would not work in the new one.
      const action = annotation.lookupMaybe(name('A'), PDFDict)
      const uri = action && nameOf(action, 'S') === 'URI' ? action.get(name('URI')) : undefined
      if (!uri) continue
      const link = only(doc, annotation, LINK_KEYS)
      link.set(name('A'), context.obj({ Type: 'Action', S: 'URI', URI: uri }))
      kept.push(context.register(link))
    } else if (MARKUP.has(subtype)) {
      pruner.appearances(annotation)
      kept.push(context.register(only(doc, annotation, MARKUP_KEYS)))
    }
  }
  return baked
}
