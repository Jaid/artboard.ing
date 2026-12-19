/** what the first bytes of an encoded image tell about it, without decoding it */
export type ImageHeader = {
  animated: boolean
  /** false only when the header rules out transparency */
  mayHaveAlpha: boolean
  /** the format by its file signature, for the formats image endpoints take; neither the type of a blob nor its file name can be trusted for this */
  mediaType?: 'image/jpeg' | 'image/png' | 'image/webp'
  /** the EXIF orientation of a JPEG from 1 to 8; 1, the default, stands for an upright image */
  orientation: number
}

const pngSignature = [0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A]
const jpegSignature = [0xFF, 0xD8, 0xFF]
/** signature, IHDR with 13 bytes of data and its checksum */
const pngHeaderLength = 33
/** RIFF, the size, WEBP and the first chunk with its size and the VP8X flags */
const webpHeaderLength = 21
const webpAnimationFlag = 0x02
const webpAlphaFlag = 0x10
const exifOrientationTag = 0x01_12
const readBytes = async (blob: Blob, start: number, length: number) => blob.slice(start, start + length).bytes()
const readType = (bytes: Uint8Array, start: number) => String.fromCodePoint(...bytes.subarray(start, start + 4))
const startsWith = (bytes: Uint8Array, signature: ReadonlyArray<number>) => signature.every((byte, index) => bytes[index] === byte)
// Repeated shots, rerolls and transparency checks share the immutable blob.
const headers = new WeakMap<Blob, Promise<ImageHeader>>
export const readImageHeader = (blob: Blob) => headers.getOrInsertComputed(blob, parseHeader)

async function parseHeader(blob: Blob): Promise<ImageHeader> {
  const head = await readBytes(blob, 0, pngHeaderLength)
  if (startsWith(head, pngSignature)) {
    return {
      mediaType: 'image/png',
      ...await readPngFlags(blob, head),
      orientation: 1,
    }
  }
  if (startsWith(head, jpegSignature)) {
    return {
      mediaType: 'image/jpeg',
      animated: false,
      mayHaveAlpha: false,
      orientation: await readJpegOrientation(blob),
    }
  }
  if (head.length >= webpHeaderLength && readType(head, 0) === 'RIFF' && readType(head, 8) === 'WEBP') {
    const chunk = readType(head, 12)
    return {
      mediaType: 'image/webp',
      animated: chunk === 'VP8X' && (head[20] & webpAnimationFlag) !== 0,
      // VP8 is always opaque. The VP8L lossless alpha bit is only a hint.
      mayHaveAlpha: chunk === 'VP8X' ? (head[20] & webpAlphaFlag) !== 0 : chunk !== 'VP8 ',
      orientation: 1,
    }
  }
  return {
    animated: false,
    mayHaveAlpha: true,
    orientation: 1,
  }
}
/** Both acTL (animation) and tRNS (transparency without an alpha channel) must precede the image data. */
async function readPngFlags(blob: Blob, head: Uint8Array) {
  let animated = false
  let mayHaveAlpha = head.length < pngHeaderLength || readType(head, 12) !== 'IHDR' || head[25] === 4 || head[25] === 6
  let offset = pngHeaderLength
  while (offset + 8 <= blob.size) {
    const chunk = await readBytes(blob, offset, 8)
    const type = readType(chunk, 4)
    animated ||= type === 'acTL'
    mayHaveAlpha ||= type === 'tRNS'
    if (type === 'IDAT' || animated && mayHaveAlpha) {
      return {
        animated,
        mayHaveAlpha,
      }
    }
    const view = new DataView(chunk.buffer, chunk.byteOffset)
    offset += 12 + view.getUint32(0)
  }
  return {
    animated,
    mayHaveAlpha: true,
  }
}
/** The orientation is a tag in the EXIF data of an APP1 segment, and every segment comes before the image data. */
async function readJpegOrientation(blob: Blob) {
  let offset = 2
  while (offset + 4 <= blob.size) {
    const marker = await readBytes(blob, offset, 4)
    if (marker[0] !== 0xFF) {
      return 1
    }
    const type = marker[1]
    // Any number of fill bytes may precede a marker.
    if (type === 0xFF) {
      offset++
      continue
    }
    // The image data starts or the image ends.
    if (type === 0xDA || type === 0xD9) {
      return 1
    }
    // TEM and the restart markers stand alone, without a length.
    if (type === 0x01 || type >= 0xD0 && type <= 0xD7) {
      offset += 2
      continue
    }
    const length = marker[2] << 8 | marker[3]
    if (type === 0xE1) {
      const segment = await readBytes(blob, offset + 4, length - 2)
      if (readType(segment, 0) === 'Exif' && segment[4] === 0 && segment[5] === 0) {
        return readTiffOrientation(segment.subarray(6))
      }
    }
    offset += 2 + length
  }
  return 1
}
/** EXIF data is a TIFF structure; the orientation is a SHORT in its first directory. */
function readTiffOrientation(tiff: Uint8Array) {
  if (tiff.length < 8) {
    return 1
  }
  const littleEndian = tiff[0] === 0x49 && tiff[1] === 0x49
  if (!littleEndian && !(tiff[0] === 0x4D && tiff[1] === 0x4D)) {
    return 1
  }
  const view = new DataView(tiff.buffer, tiff.byteOffset, tiff.byteLength)
  if (view.getUint16(2, littleEndian) !== 42) {
    return 1
  }
  const directory = view.getUint32(4, littleEndian)
  if (directory + 2 > tiff.length) {
    return 1
  }
  const count = view.getUint16(directory, littleEndian)
  for (let index = 0; index < count; index++) {
    const entry = directory + 2 + index * 12
    if (entry + 12 > tiff.length) {
      return 1
    }
    if (view.getUint16(entry, littleEndian) === exifOrientationTag) {
      const orientation = view.getUint16(entry + 8, littleEndian)
      return orientation >= 1 && orientation <= 8 ? orientation : 1
    }
  }
  return 1
}
