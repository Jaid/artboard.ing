const pngSignature = [0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A]
/** signature, then the IHDR chunk: length, type, 13 bytes of data and the checksum */
const pngHeaderLength = 33
/** PNG color types with an alpha channel: gray with alpha and RGBA */
const pngAlphaColorTypes = new Set([4, 6])
/** the VP8X flag that some frame of a WebP image carries alpha */
const webpAlphaFlag = 0x10
const readBytes = async (blob: Blob, start: number, length: number) => blob.slice(start, start + length).bytes()
const readType = (bytes: Uint8Array, start: number) => String.fromCodePoint(...bytes.subarray(start, start + 4))
/** whether an encoded image can contain transparency at all, judged from its header without decoding it; true whenever the header leaves it open */
export async function mayHaveAlpha(blob: Blob) {
  if (blob.type === 'image/jpeg') {
    return false
  }
  if (blob.type === 'image/png') {
    return pngMayHaveAlpha(blob)
  }
  if (blob.type === 'image/webp') {
    return webpMayHaveAlpha(blob)
  }
  return true
}
/** whether any pixel of RGBA data is less than fully opaque */
export function hasTranslucentPixel(data: Uint8ClampedArray) {
  for (let index = 3; index < data.length; index += 4) {
    if (data[index] < 255) {
      return true
    }
  }
  return false
}

/** Without an alpha channel, a PNG can only become transparent through a tRNS chunk, which has to come before the image data. */
async function pngMayHaveAlpha(blob: Blob) {
  const head = await readBytes(blob, 0, pngHeaderLength)
  if (head.length < pngHeaderLength || pngSignature.some((byte, index) => head[index] !== byte) || readType(head, 12) !== 'IHDR') {
    return true
  }
  if (pngAlphaColorTypes.has(head[25])) {
    return true
  }
  let offset = pngHeaderLength
  while (offset + 8 <= blob.size) {
    const chunk = await readBytes(blob, offset, 8)
    const type = readType(chunk, 4)
    if (type === 'tRNS') {
      return true
    }
    if (type === 'IDAT') {
      return false
    }
    const view = new DataView(chunk.buffer, chunk.byteOffset)
    offset += 12 + view.getUint32(0)
  }
  return true
}
/** Lossy WebP without an extended header has no alpha, and the extended header flags it. Lossless headers flag it too, but the specification calls that bit a mere hint. */
async function webpMayHaveAlpha(blob: Blob) {
  const head = await readBytes(blob, 0, 21)
  if (head.length < 21 || readType(head, 0) !== 'RIFF' || readType(head, 8) !== 'WEBP') {
    return true
  }
  const chunk = readType(head, 12)
  if (chunk === 'VP8 ') {
    return false
  }
  if (chunk === 'VP8X') {
    return (head[20] & webpAlphaFlag) !== 0
  }
  return true
}
