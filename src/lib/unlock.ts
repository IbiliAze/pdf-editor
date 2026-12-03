/**
 * Many PDFs open without a password yet are encrypted, to restrict printing or
 * copying. pdf.js reads them, but pdf-lib cannot decrypt, so anything it wrote
 * from their bytes would come out garbled.
 *
 * Returns a decrypted copy of such a file, or null when there is nothing to do:
 * it is not encrypted, or it needs a password the visitor has to type.
 */
export async function unlockRestricted(bytes: ArrayBuffer): Promise<ArrayBuffer | null> {
  // The trailer names the entry in clear text; without it there is no need to
  // load the large library that can decrypt.
  if (!new TextDecoder('latin1').decode(bytes).includes('/Encrypt')) return null
  try {
    const { PDFDocument } = await import('@cantoo/pdf-lib')
    const probe = await PDFDocument.load(bytes, { ignoreEncryption: true })
    if (!probe.isEncrypted) return null
    const doc = await PDFDocument.load(bytes, { password: '' })
    const saved = await doc.save()
    return saved.slice().buffer as ArrayBuffer
  } catch {
    return null
  }
}
