import {MAX_PIXELS} from './image.ts'
import {isRecord} from './isRecord.ts'
import {findModel} from './models/index.ts'

export type ImageRequest = {
  aspect_ratio: string
  background?: string
  input_references: Array<{
    image_url: {url: string}
    type: 'image_url'
  }>
  model: string
  n: 1
  prompt: string
  quality?: string
  resolution?: string
}
const imageDataPattern = /^data:image\/(?:jpeg|png|webp);base64,[+/0-9A-Za-z]+={0,2}$/
/** the most bytes a returned image can sensibly have: 8-bit RGBA at the 67-megapixel decoding limit, uncompressed, which is what an 8K PNG takes at most */
export const maxImageBytes = MAX_PIXELS * 4
const maxImageBase64Length = Math.ceil(maxImageBytes / 3) * 4
/** an Image API answer is the image in base64 along with a little JSON */
export const maxImageResponseBytes = maxImageBase64Length + 1_000_000
const base64Pattern = /^[+/0-9A-Za-z]+={0,2}$/
/** characters of base64 decoded at once, a multiple of 4, so only the last part can end in padding */
export const base64PartLength = 4 * 1024 * 1024
const base64PartPattern = /^[+/0-9A-Za-z]+$/
const textEncoder = new TextEncoder
const base64Key = textEncoder.encode('"b64_json"')
const jsonWhitespace: ReadonlySet<number | undefined> = new Set([0x20, 0x09, 0x0A, 0x0D])
const isJsonWhitespace = (byte: number | undefined) => jsonWhitespace.has(byte)

/** Builds the Image API request from its allowlisted fields only, failing before dispatch on anything the model does not support. Input images must be embedded; remote URLs are never sent. */
export function validateImageRequest(value: unknown): ImageRequest {
  if (!isRecord(value) || typeof value.model !== 'string' || typeof value.prompt !== 'string' || !value.prompt.trim() || value.prompt.length > 100_000) {
    throw new Error('A supported model and a nonempty prompt of at most 100,000 characters are required.')
  }
  const model = findModel(value.model)
  if (!model) {
    throw new Error('Unknown image model.')
  }
  if (typeof value.aspect_ratio !== 'string' || !model.supportsRatio(value.aspect_ratio)) {
    throw new Error('The aspect ratio is not supported by this model.')
  }
  const references = value.input_references ?? []
  if (!Array.isArray(references) || references.length > model.maxReferences) {
    throw new Error(`This model accepts at most ${model.maxReferences} reference images.`)
  }
  const input_references: ImageRequest['input_references'] = references.map(ref => {
    if (!isRecord(ref) || ref.type !== 'image_url' || !isRecord(ref.image_url) || typeof ref.image_url.url !== 'string' || !imageDataPattern.test(ref.image_url.url)) {
      throw new Error('References must be embedded PNG, JPEG or WebP images.')
    }
    return {
      type: 'image_url',
      image_url: {url: ref.image_url.url},
    }
  })
  const request: ImageRequest = {
    model: model.id,
    prompt: value.prompt,
    aspect_ratio: value.aspect_ratio,
    n: 1,
    input_references,
  }
  for (const [key, allowed] of [['resolution', model.resolutions], ['quality', model.qualities], ['background', model.backgrounds]] as const) {
    if (value[key] === undefined || value[key] === '') {
      continue
    }
    if (typeof value[key] !== 'string' || !allowed.includes(value[key])) {
      throw new Error(`Unsupported ${key} for this model.`)
    }
    request[key] = value[key]
  }
  return request
}

/** Validates a parsed Image API answer. `image` holds the bytes of an image already decoded from it, whose base64 the answer then leaves empty. */
export function parseImageResult(value: unknown, image?: Uint8Array<ArrayBuffer>) {
  if (!isRecord(value) || !Array.isArray(value.data) || !value.data.length) {
    throw new Error('The Image API returned no generated image.')
  }
  const item: unknown = value.data[0]
  const valid = isRecord(item) && typeof item.b64_json === 'string' && (image ? image.length > 0 && !item.b64_json : Boolean(item.b64_json) && item.b64_json.length <= maxImageBase64Length && base64Pattern.test(item.b64_json))
  if (!valid) {
    throw new Error('The Image API returned invalid image data.')
  }
  const type = item.media_type ?? 'image/png'
  if (typeof type !== 'string' || !['image/jpeg', 'image/png', 'image/webp'].includes(type)) {
    throw new Error('The provider returned an unsupported image format.')
  }
  const cost = isRecord(value.usage) ? value.usage.cost : undefined
  return {
    blob: new Blob([image ?? Uint8Array.fromBase64(item.b64_json as string)], {type}),
    cost: typeof cost === 'number' && Number.isFinite(cost) && cost >= 0 ? cost : undefined,
  }
}

/** where the base64 of the first image lies in the bytes of an answer, if it is written plainly, without escapes */
const findBase64 = (bytes: Uint8Array) => {
  let key = bytes.indexOf(base64Key[0])
  while (key >= 0 && !base64Key.every((byte, index) => bytes[key + index] === byte)) {
    key = bytes.indexOf(base64Key[0], key + 1)
  }
  if (key < 0) {
    return
  }
  let offset = key + base64Key.length
  while (isJsonWhitespace(bytes[offset])) {
    offset++
  }
  if (bytes[offset] !== 0x3A) {
    return
  }
  offset++
  while (isJsonWhitespace(bytes[offset])) {
    offset++
  }
  if (bytes[offset] !== 0x22) {
    return
  }
  const start = offset + 1
  const end = bytes.indexOf(0x22, start)
  if (end === -1 || end - start > maxImageBase64Length || bytes.subarray(start, end).includes(0x5C)) {
    return
  }
  return {
    start,
    end,
  }
}
/** Decodes base64 part by part, so no string longer than a part is ever made. */
export const decodeBase64Parts = (bytes: Uint8Array, partLength = base64PartLength) => {
  const decoder = new TextDecoder
  const parts: Array<Uint8Array> = []
  let length = 0
  for (let offset = 0; offset < bytes.length; offset += partLength) {
    const text = decoder.decode(bytes.subarray(offset, offset + partLength))
    const last = offset + partLength >= bytes.length
    if (!(last ? base64Pattern : base64PartPattern).test(text)) {
      throw new Error('The Image API returned invalid image data.')
    }
    const part = Uint8Array.fromBase64(text)
    parts.push(part)
    length += part.length
  }
  const image = new Uint8Array(length)
  let offset = 0
  for (const part of parts) {
    image.set(part, offset)
    offset += part.length
  }
  return image
}

/**
 * Reads the bytes of an Image API answer.
 *
 * The image is decoded straight from the bytes, part by part. Decoding the whole answer as text instead would make strings as long as the base64 of the image – hundreds of megabytes at 8K, twice over, in the JavaScript heap of the tab, for every shot at once. An answer whose base64 is not written plainly is parsed the usual way.
 */
export function readImageResult(bytes: Uint8Array) {
  const decoder = new TextDecoder
  const range = findBase64(bytes)
  if (range) {
    const image = decodeBase64Parts(bytes.subarray(range.start, range.end))
    // The answer without its base64 is small.
    const rest = decoder.decode(bytes.subarray(0, range.start)) + decoder.decode(bytes.subarray(range.end))
    return parseImageResult(JSON.parse(rest), image)
  }
  return parseImageResult(JSON.parse(decoder.decode(bytes)))
}

export async function readBoundedBody(response: Response, limit: number, signal?: AbortSignal): Promise<Uint8Array<ArrayBuffer>> {
  if (Number(response.headers.get('content-length')) > limit) {
    await response.body?.cancel()
    throw new Error('The payload exceeds the size limit.')
  }
  const reader = response.body?.getReader()
  if (!reader) {
    throw new Error('Missing response body.')
  }
  const chunks: Array<Uint8Array> = []
  let length = 0
  try {
    while (true) {
      signal?.throwIfAborted()
      const next = await reader.read()
      if (next.done) {
        break
      }
      length += next.value.byteLength
      if (length > limit) {
        throw new Error('The payload exceeds the size limit.')
      }
      chunks.push(next.value)
    }
    const result = new Uint8Array(length)
    let offset = 0
    for (const chunk of chunks) {
      result.set(chunk, offset)
      offset += chunk.byteLength
    }
    return result
  } catch (error) {
    await reader.cancel().catch(() => {})
    throw error
  } finally {
    reader.releaseLock()
  }
}
