import {hasTranslucentPixel} from './scan.ts'

export type TransparencyRequest = {
  blob: Blob
  id: number
}

export type TransparencyResponse = {
  error?: string
  id: number
  transparent?: boolean
}

/** pixels per readback: huge images need no full-size copy, and transparency near the top ends the scan early */
const stripPixels = 2 ** 20
async function scan(blob: Blob) {
  const bitmap = await createImageBitmap(blob, {colorSpaceConversion: 'none'})
  try {
    const {width, height} = bitmap
    const rows = Math.max(1, Math.min(height, Math.floor(stripPixels / width)))
    const canvas = new OffscreenCanvas(width, rows)
    const context = canvas.getContext('2d', {willReadFrequently: true})
    if (!context) {
      throw new Error('2D canvas context is unavailable')
    }
    for (let top = 0; top < height; top += rows) {
      const strip = Math.min(rows, height - top)
      // Drawn over the previous strip, transparent pixels would take on its opaque ones.
      context.clearRect(0, 0, width, rows)
      context.drawImage(bitmap, 0, top, width, strip, 0, 0, width, strip)
      if (hasTranslucentPixel(context.getImageData(0, 0, width, strip).data)) {
        return true
      }
    }
    return false
  } finally {
    bitmap.close()
  }
}
addEventListener('message', (event: MessageEvent<TransparencyRequest>) => {
  const {id, blob} = event.data
  scan(blob).then(transparent => postMessage({
    id,
    transparent,
  } satisfies TransparencyResponse)).catch((error: unknown) => postMessage({
    id,
    error: String(error),
  } satisfies TransparencyResponse))
})
