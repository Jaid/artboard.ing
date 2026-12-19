import type {InputImageLimits} from '#src/lib/models/index.ts'
import type {InputRecoder, UpstreamSource} from '#src/lib/upstreamImages.ts'

import {describe, expect, jest, test} from 'bun:test'

import {defaultInputLimits} from '#src/lib/models/index.ts'
import {encodeUpstreamImages, findInputProblem, fitInputSize, shrinkInputSize} from '#src/lib/upstreamImages.ts'

import {chunk, png, webp} from './lib/images.ts'

const limits = (extra: Partial<InputImageLimits> = {}): InputImageLimits => ({
  ...defaultInputLimits,
  ...extra,
})
const source = (blob: Blob, width = 64, height = 48): UpstreamSource => ({
  blob,
  bitmap: {} as ImageBitmap,
  width,
  height,
})
/** pretends to recode, taking the whole budget */
const createRecoder = () => jest.fn<InputRecoder>(async (_image, _limits, budget) => new Blob([new Uint8Array(budget)], {type: 'image/webp'}))
describe('input image sizes', () => {
  test('images within the limits keep their size', () => {
    expect(fitInputSize({
      width: 4096,
      height: 3072,
    }, limits())).toEqual({
      width: 4096,
      height: 3072,
    })
  })
  test('larger images shrink to the largest size of their shape within the limits', () => {
    const fitted = fitInputSize({
      width: 6000,
      height: 4000,
    }, limits({maxPixels: 16_777_216}))
    expect(fitted.width * fitted.height).toBeLessThanOrEqual(16_777_216)
    expect(fitted.width * fitted.height).toBeGreaterThan(16_700_000)
    expect(Math.abs(fitted.width / fitted.height - 1.5)).toBeLessThan(0.001)
    // Recoded images become WebP, whose edges end at 16 383 px.
    expect(fitInputSize({
      width: 16_384,
      height: 100,
    }, limits())).toEqual({
      width: 16_383,
      height: 99,
    })
  })
  test('images with too short an edge are enlarged until it is long enough', () => {
    expect(fitInputSize({
      width: 100,
      height: 50,
    }, limits({minEdge: 256}))).toEqual({
      width: 512,
      height: 256,
    })
    expect(fitInputSize({
      width: 30,
      height: 61,
    }, limits({minEdge: 256}))).toEqual({
      width: 256,
      height: 521,
    })
    expect(() => fitInputSize({
      width: 10_000,
      height: 10,
    }, limits({minEdge: 256}))).toThrow('too narrow')
  })
  test('each round shrinks the shape, but never below the shortest edge the model takes', () => {
    expect(shrinkInputSize({
      width: 4000,
      height: 3000,
    }, 0.5, limits())).toEqual({
      width: 2000,
      height: 1500,
    })
    expect(shrinkInputSize({
      width: 300,
      height: 600,
    }, 0.5, limits({minEdge: 256}))).toEqual({
      width: 256,
      height: 512,
    })
    expect(shrinkInputSize({
      width: 256,
      height: 512,
    }, 0.5, limits({minEdge: 256}))).toBeUndefined()
  })
})
describe('input image problems', () => {
  const image = {
    width: 64,
    height: 48,
    bytes: 1000,
  }
  const header = {
    animated: false,
    mayHaveAlpha: false,
    mediaType: 'image/png',
    orientation: 1,
  } as const
  test('an image the model takes as it is has no problem', () => {
    expect(findInputProblem(image, header, limits(), 1000)).toBeUndefined()
  })
  test('formats, animations, orientations, sizes and bytes the model cannot take are problems', () => {
    expect(findInputProblem(image, {
      ...header,
      mediaType: undefined,
    }, limits(), 1000)).toBe('format')
    expect(findInputProblem(image, {
      ...header,
      animated: true,
    }, limits(), 1000)).toBe('animated')
    expect(findInputProblem(image, {
      ...header,
      orientation: 6,
    }, limits(), 1000)).toBe('orientation')
    expect(findInputProblem(image, header, limits({maxPixels: 3000}), 1000)).toBe('pixels')
    expect(findInputProblem(image, header, limits({maxEdge: 63}), 1000)).toBe('pixels')
    expect(findInputProblem(image, header, limits({minEdge: 49}), 1000)).toBe('pixels')
    expect(findInputProblem(image, header, limits(), 999)).toBe('bytes')
  })
})
describe('input image encoding', () => {
  test('images the model takes as they are keep their very bytes, in their order', async () => {
    const recode = createRecoder()
    const images = [png({length: 100}), png(), webp('VP8 ')]
    const encoded = await encodeUpstreamImages(images.map(blob => source(blob)), limits(), recode)
    expect(encoded).toEqual(images)
    expect(encoded.every((blob, index) => blob === images[index])).toBe(true)
    expect(recode).not.toHaveBeenCalled()
  })
  test('a mislabeled image is announced by its real format without being recoded', async () => {
    const recode = createRecoder()
    const mislabeled = png({type: 'image/jpeg'})
    const [encoded] = await encodeUpstreamImages([source(mislabeled)], limits(), recode)
    expect(encoded.type).toBe('image/png')
    expect(await encoded.bytes()).toEqual(await mislabeled.bytes())
    expect(recode).not.toHaveBeenCalled()
  })
  test('rotated, animated and unknown images are recoded', async () => {
    const recode = createRecoder()
    const images = [Bun.file('test/fixtures/rotated.jpg'), png({chunks: [chunk('acTL', 8)]}), Bun.file('test/fixtures/red.jxl'), png()]
    const encoded = await encodeUpstreamImages(images.map(blob => source(blob)), limits(), recode)
    expect(recode).toHaveBeenCalledTimes(3)
    expect(encoded.slice(0, 3).every(blob => blob.type === 'image/webp')).toBe(true)
    expect(encoded[3]).toBe(images[3])
  })
  test('images share the bytes of the request, the smaller ones leaving what they do not need to the larger ones', async () => {
    const recode = createRecoder()
    const large = png({length: 2000})
    const small = png({length: 100})
    const medium = png({length: 600})
    const encoded = await encodeUpstreamImages([large, small, medium].map(blob => source(blob)), limits({totalBytes: 2400}), recode)
    // The small and the medium image fit their shares of 800 and 1121 bytes, which leaves the rest to the large one.
    expect(encoded[1]).toBe(small)
    expect(encoded[2]).toBe(medium)
    expect(recode).toHaveBeenCalledTimes(1)
    expect(recode.mock.calls[0][0].blob).toBe(large)
    expect(recode.mock.calls[0][2]).toBe(2400 - small.size - medium.size)
    expect(encoded.reduce((sum, blob) => sum + blob.size, 0)).toBeLessThanOrEqual(2400)
  })
  test('no image exceeds the limit for a single image, whatever is left of the request', async () => {
    const recode = createRecoder()
    const large = png({length: 2000})
    await encodeUpstreamImages([source(large)], limits({
      maxBytes: 1500,
      totalBytes: 30_000,
    }), recode)
    expect(recode.mock.calls[0][2]).toBe(1500)
  })
  test('images beyond the size limits of the model are recoded', async () => {
    const recode = createRecoder()
    await encodeUpstreamImages([source(png(), 6000, 4000), source(png(), 100, 100)], limits({
      maxPixels: 16_777_216,
      minEdge: 256,
    }), recode)
    expect(recode).toHaveBeenCalledTimes(2)
  })
})
