import {describe, expect, test} from 'bun:test'

import {defaultBackdrop, normalizeBackdrop} from '#src/lib/backdrop.ts'
import {hasTranslucentPixel, mayHaveAlpha} from '#src/lib/transparency/scan.ts'

const encoder = new TextEncoder
const ascii = (text: string) => encoder.encode(text)
/** a chunk with a zeroed checksum, which the header check does not verify */
const chunk = (type: string, length = 0) => {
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
const png = (colorType: number, ...chunks: Array<Uint8Array<ArrayBuffer>>) => new Blob([new Uint8Array([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A]), ihdr(colorType), ...chunks, chunk('IDAT', 4), chunk('IEND')], {type: 'image/png'})
const webp = (fourCc: string, flags = 0) => {
  const bytes = new Uint8Array(30)
  bytes.set([...ascii('RIFF'), 22, 0, 0, 0, ...ascii('WEBP'), ...ascii(fourCc), 10, 0, 0, 0, flags])
  return new Blob([bytes], {type: 'image/webp'})
}
const rgba = (...alphas: Array<number>) => new Uint8ClampedArray(alphas.flatMap(alpha => [10, 20, 30, alpha]))
describe('transparency', () => {
  test('JPEG and PNG without an alpha channel or tRNS chunk cannot be transparent', async () => {
    expect(await mayHaveAlpha(new Blob([new Uint8Array([0xFF, 0xD8, 0xFF])], {type: 'image/jpeg'}))).toBe(false)
    expect(await mayHaveAlpha(Bun.file('test/fixtures/red.png'))).toBe(false)
    expect(await mayHaveAlpha(png(2))).toBe(false)
    expect(await mayHaveAlpha(png(3, chunk('PLTE', 3)))).toBe(false)
  })
  test('PNG with an alpha channel or a tRNS chunk before its image data may be', async () => {
    expect(await mayHaveAlpha(png(6))).toBe(true)
    expect(await mayHaveAlpha(png(4))).toBe(true)
    // Ancillary chunks of any size come before it.
    expect(await mayHaveAlpha(png(3, chunk('iCCP', 70_000), chunk('PLTE', 3), chunk('tRNS', 1)))).toBe(true)
    expect(await mayHaveAlpha(png(2, chunk('tEXt', 9), chunk('tRNS', 6)))).toBe(true)
  })
  test('WebP is opaque when lossy without an extended header or when that header flags no alpha', async () => {
    expect(await mayHaveAlpha(webp('VP8 '))).toBe(false)
    expect(await mayHaveAlpha(webp('VP8X'))).toBe(false)
    expect(await mayHaveAlpha(webp('VP8X', 0x10))).toBe(true)
    // Lossless bitstreams only hint at alpha.
    expect(await mayHaveAlpha(webp('VP8L'))).toBe(true)
  })
  test('unknown types and broken headers leave it open', async () => {
    expect(await mayHaveAlpha(new Blob([], {type: 'image/png'}))).toBe(true)
    expect(await mayHaveAlpha(new Blob([new Uint8Array(40)], {type: 'image/png'}))).toBe(true)
    expect(await mayHaveAlpha(new Blob([], {type: 'image/webp'}))).toBe(true)
    expect(await mayHaveAlpha(new Blob([], {type: 'image/avif'}))).toBe(true)
    const truncated = await png(2, chunk('tEXt', 9)).slice(0, 50).bytes()
    expect(await mayHaveAlpha(new Blob([truncated], {type: 'image/png'}))).toBe(true)
  })
  test('a single pixel short of full opacity counts', () => {
    expect(hasTranslucentPixel(rgba(255, 255, 255))).toBe(false)
    expect(hasTranslucentPixel(rgba(255, 254, 255))).toBe(true)
    expect(hasTranslucentPixel(rgba(255, 255, 0))).toBe(true)
    expect(hasTranslucentPixel(new Uint8ClampedArray)).toBe(false)
  })
})
describe('backdrop', () => {
  test('the checkerboard and #rrggbb colors are kept, anything else falls back to the checkerboard', () => {
    expect(normalizeBackdrop('checkerboard')).toBe('checkerboard')
    expect(normalizeBackdrop('#C0FFEE')).toBe('#c0ffee')
    for (const value of [null, undefined, '', 'red', '#fff', '#c0ffee80', 'url(https://example.com)']) {
      expect(normalizeBackdrop(value)).toBe(defaultBackdrop)
    }
  })
})
