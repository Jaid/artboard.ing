import type {Size} from './geometry.ts'
import type {ImageHeader} from './imageHeader.ts'
import type {InputImageLimits} from './models/index.ts'

import {drawScaled, encodeCanvas, encodeLossless, fitWithinLimits, MAX_WEBP_EDGE} from './image.ts'
import {readImageHeader} from './imageHeader.ts'

/** an input image as the project holds it */
export type UpstreamSource = Size & {
  bitmap: ImageBitmap
  blob: Blob
}
/** Recodes an input image within the limits and a byte budget. */
export type InputRecoder = (image: UpstreamSource, limits: InputImageLimits, budget: number) => Promise<Blob>
/** why a model cannot take an input image as it is */
export type InputProblem = 'animated' | 'bytes' | 'format' | 'orientation' | 'pixels'

/** quality of the lossy WebP that an input image becomes where it does not fit its share of the request losslessly */
const lossyQuality = 0.95
/** Each round scales a lossy image that is still too large down by a little more than its overshoot, so the next one rarely misses again. */
const shrinkMargin = 0.95
const describeBytes = (bytes: number) => `${(bytes / 1_000_000).toFixed(1)} mb`
const getEdges = ({width, height}: Size) => (width >= height ? {
  long: width,
  short: height,
} : {
  long: height,
  short: width,
})
/** the size with the given shorter edge and the longer one following it */
const withShortEdge = (size: Size, short: number, round: (edge: number) => number): Size => {
  const edges = getEdges(size)
  const long = Math.max(1, round(edges.long * short / edges.short))
  return size.width >= size.height ? {
    width: long,
    height: short,
  } : {
    width: short,
    height: long,
  }
}

/**
 * the size an input image is recoded at: the largest within the limits, or the smallest whose shorter edge is long enough
 *
 * Recoded images become WebP, so their edges also stay within WebP’s.
 */
export const fitInputSize = (size: Size, limits: InputImageLimits): Size => {
  const maxEdge = Math.min(limits.maxEdge, MAX_WEBP_EDGE)
  const fitted = fitWithinLimits(size, maxEdge, limits.maxPixels)
  if (getEdges(fitted).short >= limits.minEdge) {
    return fitted
  }
  const enlarged = withShortEdge(fitted, limits.minEdge, Math.ceil)
  if (getEdges(enlarged).long > maxEdge || enlarged.width * enlarged.height > limits.maxPixels) {
    throw new Error(`An input image of ${size.width}×${size.height} px is too narrow for this model, which needs at least ${limits.minEdge} px on the shorter edge within ${maxEdge} px on the longer one and ${limits.maxPixels} px in total.`)
  }
  return enlarged
}

/** the size of the next smaller round, or undefined where the shorter edge cannot shrink any further */
export const shrinkInputSize = (size: Size, factor: number, limits: InputImageLimits): Size | undefined => {
  const {short} = getEdges(size)
  const next = Math.max(limits.minEdge, Math.floor(short * factor))
  return next < short ? withShortEdge(size, next, Math.floor) : undefined
}

/** why a model cannot take an input image as it is, or undefined if it can */
export const findInputProblem = (image: Size & {bytes: number}, header: ImageHeader, limits: InputImageLimits, budget: number): InputProblem | undefined => {
  if (!header.mediaType) {
    return 'format'
  }
  // Providers may take the first frame or refuse the image, and they may ignore the orientation, while the project shows the first frame upright.
  if (header.animated) {
    return 'animated'
  }
  if (header.orientation !== 1) {
    return 'orientation'
  }
  const {long, short} = getEdges(image)
  if (long > limits.maxEdge || short < limits.minEdge || image.width * image.height > limits.maxPixels) {
    return 'pixels'
  }
  if (image.bytes > budget) {
    return 'bytes'
  }
  return undefined
}

/**
 * Recodes an input image at the highest quality within the limits and the budget: losslessly at the largest size first, then as a lossy WebP, scaling it down only while that is still too large.
 *
 * The pixels come from the decoded bitmap, so the image is upright, still and in sRGB, whatever its original bytes are.
 */
export const recodeInputImage: InputRecoder = async ({bitmap, width, height}, limits, budget) => {
  let size: Size | undefined = fitInputSize({
    width,
    height,
  }, limits)
  /** bytes per pixel of the lossless encoding, so later rounds skip it where it cannot fit */
  let losslessDensity = 0
  while (size) {
    const pixels = size.width * size.height
    const canvas = drawScaled(bitmap, size)
    if (losslessDensity * pixels <= budget) {
      const lossless = await encodeLossless(canvas)
      if (lossless.size <= budget) {
        return lossless
      }
      losslessDensity = lossless.size / pixels
    }
    const lossy = await encodeCanvas(canvas, 'webp', lossyQuality)
    if (lossy.size <= budget) {
      return lossy
    }
    size = shrinkInputSize(size, Math.sqrt(budget / lossy.size) * shrinkMargin, limits)
  }
  throw new Error(`An input image of ${width}×${height} px does not fit into ${describeBytes(budget)}, not even at the smallest size this model takes.`)
}

/**
 * Prepares the input images of a request for its model. Each one the model takes as it is keeps its very bytes, every other one is recoded at the highest quality the limits allow.
 *
 * The images share the byte budget of the request. The smallest come first, so what they leave over goes to the larger ones. The result only depends on the images and the limits, so a request sent again with the same images carries the same bytes.
 */
export async function encodeUpstreamImages(images: ReadonlyArray<UpstreamSource>, limits: InputImageLimits, recode: InputRecoder = recodeInputImage): Promise<Array<Blob>> {
  const order = images.keys().toArray().toSorted((a, b) => images[a].blob.size - images[b].blob.size)
  const encoded = new Map<number, Blob>
  let remaining = limits.totalBytes
  for (const [position, index] of order.entries()) {
    const image = images[index]
    const budget = Math.min(limits.maxBytes, Math.floor(remaining / (order.length - position)))
    const header = await readImageHeader(image.blob)
    const problem = findInputProblem({
      width: image.width,
      height: image.height,
      bytes: image.blob.size,
    }, header, limits, budget)
    let blob: Blob
    if (problem) {
      blob = await recode(image, limits, budget)
    } else {
      // The signature decides the format, so a JPEG named “.png” is not announced as a PNG.
      blob = image.blob.type === header.mediaType ? image.blob : new Blob([image.blob], {type: header.mediaType})
    }
    encoded.set(index, blob)
    remaining -= blob.size
  }
  return images.map((_, index) => encoded.get(index)!)
}
