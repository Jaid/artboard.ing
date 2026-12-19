const encoder = new TextEncoder
const ascii = (text: string) => encoder.encode(text)
/** a chunk with a zeroed checksum, which the header check does not verify */
export const chunk = (type: string, length = 0) => {
  const bytes = new Uint8Array(12 + length)
  const view = new DataView(bytes.buffer)
  view.setUint32(0, length)
  bytes.set(ascii(type), 4)
  return bytes
}
const ihdr = (colorType: number) => {
  const bytes = chunk('IHDR', 13)
  const view = new DataView(bytes.buffer)
  view.setUint32(8, 16)
  view.setUint32(12, 16)
  bytes[16] = 8
  bytes[17] = colorType
  return bytes
}
export const png = ({chunks = [], colorType = 2, length = 4, type = 'image/png'}: {
  chunks?: ReadonlyArray<Uint8Array<ArrayBuffer>>
  colorType?: number
  length?: number
  type?: string
} = {}) => new Blob([new Uint8Array([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A]), ihdr(colorType), ...chunks, chunk('IDAT', length), chunk('IEND')], {type})
export const webp = (fourCc: string, flags = 0) => {
  const bytes = new Uint8Array(30)
  bytes.set([...ascii('RIFF'), 22, 0, 0, 0, ...ascii('WEBP'), ...ascii(fourCc), 10, 0, 0, 0, flags])
  return new Blob([bytes], {type: 'image/webp'})
}
/** a JPEG whose EXIF data in an APP1 segment has an orientation, after an APP0 segment and before the image data */
export const jpeg = (orientation?: number, littleEndian = true) => {
  const tiff = new Uint8Array(26)
  const view = new DataView(tiff.buffer)
  tiff.set(ascii(littleEndian ? 'II' : 'MM'))
  view.setUint16(2, 42, littleEndian)
  view.setUint32(4, 8, littleEndian)
  view.setUint16(8, 1, littleEndian)
  // An image description stands in where there is no orientation.
  view.setUint16(10, orientation === undefined ? 0x01_0E : 0x01_12, littleEndian)
  view.setUint16(12, 3, littleEndian)
  view.setUint32(14, 1, littleEndian)
  view.setUint16(18, orientation ?? 0, littleEndian)
  const exif = new Uint8Array([...ascii('Exif'), 0, 0, ...tiff])
  const length = exif.length + 2
  return new Blob([new Uint8Array([0xFF, 0xD8, 0xFF, 0xE0, 0, 4, 0, 0, 0xFF, 0xE1, length >> 8, length & 0xFF]), exif, new Uint8Array([0xFF, 0xDA, 0, 2, 0xFF, 0xD9])], {type: 'image/jpeg'})
}
