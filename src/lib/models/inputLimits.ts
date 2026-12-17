import {MAX_EDGE, MAX_PIXELS} from '../image.ts'

/** what a model accepts as a single input image and as all input images of one request together */
export type InputImageLimits = {
  /** bytes of a single encoded image */
  maxBytes: number
  /** pixels of its longer edge */
  maxEdge: number
  /** pixels of a single image, width times height */
  maxPixels: number
  /** pixels of its shorter edge, at least */
  minEdge: number
  /** bytes of all encoded images of a request together */
  totalBytes: number
}

/**
 * limits that every provider behind the catalog honors, as of 2026-12-17
 *
 * OpenRouter refuses a request whose images exceed 30 MB together (“Downloaded image content cannot exceed 30MB”), and xAI takes at most 20 MiB per image. Neither OpenRouter nor the providers documents a resolution limit for most models, so the decoding limits of the app apply.
 */
export const defaultInputLimits: InputImageLimits = {
  maxBytes: 20_000_000,
  maxEdge: MAX_EDGE,
  maxPixels: MAX_PIXELS,
  minEdge: 1,
  totalBytes: 30_000_000,
}

/** Applies each set of limits over the previous ones; limits a set leaves out or gives as undefined stay as they are. */
export const mergeInputLimits = (base: InputImageLimits, ...layers: ReadonlyArray<Partial<InputImageLimits> | undefined>): InputImageLimits => {
  const merged = {...base}
  for (const layer of layers) {
    for (const [key, value] of Object.entries(layer ?? {}) as Array<[keyof InputImageLimits, number | undefined]>) {
      if (value !== undefined) {
        merged[key] = value
      }
    }
  }
  return merged
}
