import type {Size} from './geometry.ts'

export type DecodedImage = Size & {
  bitmap: ImageBitmap
}

export type ImageFormat = 'jpeg' | 'png' | 'webp'

/** formats every image endpoint takes; imports in them keep their original bytes, which can then be sent as they are */
export const upstreamMediaTypes: ReadonlySet<string> = new Set(['image/jpeg', 'image/png', 'image/webp'])
const extensionMediaTypes: Record<string, string> = {
  avif: 'image/avif',
  bmp: 'image/bmp',
  gif: 'image/gif',
  heic: 'image/heic',
  heif: 'image/heif',
  ico: 'image/x-icon',
  jfif: 'image/jpeg',
  jpeg: 'image/jpeg',
  jpg: 'image/jpeg',
  jxl: 'image/jxl',
  png: 'image/png',
  svg: 'image/svg+xml',
  tif: 'image/tiff',
  tiff: 'image/tiff',
  webp: 'image/webp',
}

/** Some platforms report an empty MIME type for newer formats like JXL, so the extension serves as fallback. */
export const getMediaType = (file: Blob & {name?: string}) => {
  if (file.type) {
    return file.type
  }
  const extension = file.name?.split('.').at(-1)?.toLowerCase()
  return extension ? extensionMediaTypes[extension] ?? '' : ''
}

export const looksLikeImage = (file: Blob & {name?: string}) => getMediaType(file).startsWith('image/')

export const MAX_EDGE = 16_384
/** 8192², the budget Nano Banana 3 renders 8K in, like 10,880 × 6,120 px for 16:9, so those answers keep their very bytes; also 16,384 × 4,096 px */
export const MAX_PIXELS = 67_108_864
/** WebP cannot store images with an edge beyond this */
export const MAX_WEBP_EDGE = 16_383
export function validateDimensions(width: number, height: number) {
  if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0 || width > MAX_EDGE || height > MAX_EDGE || width * height > MAX_PIXELS) {
    throw new Error('This image exceeds the 67-megapixel or 16,384-pixel edge limit. Choose a smaller export scale or frame.')
  }
}
/** the largest size of the same shape within an edge and a pixel limit; a size within both stays as it is */
export const fitWithinLimits = (size: Size, maxEdge = MAX_EDGE, maxPixels = MAX_PIXELS): Size => {
  const scale = Math.min(1, maxEdge / Math.max(size.width, size.height), Math.sqrt(maxPixels / (size.width * size.height)))
  if (scale >= 1) {
    return {
      width: size.width,
      height: size.height,
    }
  }
  // Rounding down keeps both limits.
  return {
    width: Math.max(1, Math.floor(size.width * scale)),
    height: Math.max(1, Math.floor(size.height * scale)),
  }
}
export const createCanvas = (width: number, height: number) => {
  width = Math.max(1, Math.round(width))
  height = Math.max(1, Math.round(height))
  validateDimensions(width, height)
  return new OffscreenCanvas(width, height)
}

export const getContext = (canvas: OffscreenCanvas) => {
  const context = canvas.getContext('2d')
  if (!context) {
    throw new Error('2D canvas context is unavailable')
  }
  context.imageSmoothingEnabled = true
  context.imageSmoothingQuality = 'high'
  return context
}

const fallbackVectorSize = 1024
const rasterizeSvg = async (blob: Blob) => {
  const url = URL.createObjectURL(blob)
  try {
    const image = new Image
    image.decoding = 'async'
    image.src = url
    await image.decode()
    let width = image.naturalWidth
    let height = image.naturalHeight
    if (!width || !height) {
      width = fallbackVectorSize
      height = fallbackVectorSize
    }
    const longSide = Math.max(width, height)
    // Vector graphics often declare tiny intrinsic sizes, so they get rasterized at a useful resolution, and huge ones at the largest the decoding limits allow.
    if (longSide < fallbackVectorSize) {
      const scale = fallbackVectorSize / longSide
      width = Math.round(width * scale)
      height = Math.round(height * scale)
    }
    const size = fitWithinLimits({
      width,
      height,
    })
    // createImageBitmap returns a blank bitmap for an SVG without natural dimensions, like one with just a viewBox, while drawing renders it at the target size.
    const canvas = createCanvas(size.width, size.height)
    getContext(canvas).drawImage(image, 0, 0, canvas.width, canvas.height)
    return canvas.transferToImageBitmap()
  } finally {
    URL.revokeObjectURL(url)
  }
}
const decodeBitmap = (blob: Blob) => (blob.type === 'image/svg+xml' ? rasterizeSvg(blob) : createImageBitmap(blob))

/**
 * Decodes an image of the project, refusing one beyond the decoding limits.
 * There is no limit on the file size: the pixels decide the memory a bitmap takes, and an uncompressed 67-megapixel image alone has 268 mb.
 */
export const decodeImage = async (blob: Blob): Promise<DecodedImage> => {
  const bitmap = await decodeBitmap(blob)
  try {
    validateDimensions(bitmap.width, bitmap.height)
  } catch (error) {
    bitmap.close()
    throw error
  }
  return {
    bitmap,
    width: bitmap.width,
    height: bitmap.height,
  }
}

export const encodeCanvas = (canvas: OffscreenCanvas, format: ImageFormat = 'png', quality?: number) => canvas.convertToBlob({
  type: `image/${format}`,
  quality,
})

/** Encodes as WebP, which Chromium encodes losslessly at quality 1, or as PNG where an edge is too long for WebP. */
export const encodeLossless = (canvas: OffscreenCanvas) => (Math.max(canvas.width, canvas.height) <= MAX_WEBP_EDGE ? encodeCanvas(canvas, 'webp', 1) : encodeCanvas(canvas))

export const fitWithin = (size: Size, maxSide: number): Size => {
  const longSide = Math.max(size.width, size.height)
  if (longSide <= maxSide) {
    return {
      width: size.width,
      height: size.height,
    }
  }
  const scale = maxSide / longSide
  return {
    width: Math.max(1, Math.round(size.width * scale)),
    height: Math.max(1, Math.round(size.height * scale)),
  }
}

export const drawScaled = (bitmap: ImageBitmap, size: Size, background?: string) => {
  const canvas = createCanvas(size.width, size.height)
  const context = getContext(canvas)
  if (background) {
    context.fillStyle = background
    context.fillRect(0, 0, canvas.width, canvas.height)
  }
  context.drawImage(bitmap, 0, 0, canvas.width, canvas.height)
  return canvas
}

/**
 * Prepares an image that enters the project – an import or a generated result – to be stored and displayed as a layer.
 * PNG, JPEG and WebP keep their original bytes. Other formats are recoded losslessly, and an image beyond the decoding limits is scaled down to the largest size within them instead of being refused.
 */
export const normalizeImage = async (file: Blob & {name?: string}) => {
  const mediaType = getMediaType(file)
  const typed = file.type === mediaType ? file : new Blob([file], {type: mediaType})
  const bitmap = await decodeBitmap(typed)
  const size = fitWithinLimits(bitmap)
  if (upstreamMediaTypes.has(mediaType) && size.width === bitmap.width && size.height === bitmap.height) {
    try {
      validateDimensions(bitmap.width, bitmap.height)
    } catch (error) {
      bitmap.close()
      throw error
    }
    const decoded: DecodedImage = {
      bitmap,
      width: bitmap.width,
      height: bitmap.height,
    }
    return {
      blob: typed,
      decoded,
    }
  }
  let blob: Blob
  try {
    blob = await encodeLossless(drawScaled(bitmap, size))
  } finally {
    bitmap.close()
  }
  return {
    blob,
    decoded: await decodeImage(blob),
  }
}

export const blobToDataUrl = (blob: Blob) => new Promise<string>((resolve, reject) => {
  const reader = new FileReader
  reader.addEventListener('load', () => resolve(reader.result as string))
  reader.addEventListener('error', () => reject(reader.error ?? new Error('Could not read blob')))
  reader.readAsDataURL(blob)
})

export const maxUpstreamSide = 2048
const maxUpstreamBytes = 4_000_000

/**
 * Prepares an image for an upstream image endpoint.
 * Formats the endpoints do not accept (SVG, JXL, AVIF, …) and oversized images are converted to WebP on the fly.
 */
export const prepareUpstreamImage = async ({blob, bitmap, width, height}: DecodedImage & {blob: Blob}): Promise<{
  blob: Blob
  dataUrl: string
}> => {
  const isAccepted = upstreamMediaTypes.has(blob.type)
  const isSmallEnough = Math.max(width, height) <= maxUpstreamSide && blob.size <= maxUpstreamBytes
  if (isAccepted && isSmallEnough) {
    return {
      blob,
      dataUrl: await blobToDataUrl(blob),
    }
  }
  const converted = await encodeCanvas(drawScaled(bitmap, fitWithin({
    width,
    height,
  }, maxUpstreamSide)), 'webp', 0.94)
  return {
    blob: converted,
    dataUrl: await blobToDataUrl(converted),
  }
}

export const createThumbnailDataUrl = async (bitmap: ImageBitmap, maxSide = 192) => {
  const canvas = drawScaled(bitmap, fitWithin({
    width: bitmap.width,
    height: bitmap.height,
  }, maxSide))
  return blobToDataUrl(await encodeCanvas(canvas, 'webp', 0.85))
}
