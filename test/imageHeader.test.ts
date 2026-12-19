import type {ImageHeader} from '#src/lib/imageHeader.ts'

import {describe, expect, test} from 'bun:test'

import {readImageHeader} from '#src/lib/imageHeader.ts'

import {chunk, jpeg, png, webp} from './lib/images.ts'

const expectHeader = async (blob: Blob, expected: Partial<ImageHeader>) => expect(readImageHeader(blob)).resolves.toMatchObject(expected)
describe('image headers', () => {
  test('the format comes from the signature, not from the type of the blob', async () => {
    await expectHeader(jpeg(), {
      mediaType: 'image/jpeg',
      mayHaveAlpha: false,
    })
    await expectHeader(webp('VP8 '), {mediaType: 'image/webp'})
    for (const blob of [Bun.file('test/fixtures/red.jxl'), Bun.file('test/fixtures/logo.svg'), new Blob([])]) {
      await expect(readImageHeader(blob)).resolves.toEqual({
        animated: false,
        mayHaveAlpha: true,
        orientation: 1,
      })
    }
  })
  test('the EXIF orientation of a JPEG is read in either byte order, behind other segments', async () => {
    // a real file, written by ExifTool in big-endian order
    await expectHeader(Bun.file('test/fixtures/rotated.jpg'), {orientation: 6})
    await expectHeader(jpeg(3), {orientation: 3})
    await expectHeader(jpeg(8, false), {orientation: 8})
    await expectHeader(jpeg(), {orientation: 1})
    await expectHeader(jpeg(1), {orientation: 1})
    await expectHeader(jpeg(9), {orientation: 1})
    await expectHeader(new Blob([new Uint8Array([0xFF, 0xD8, 0xFF, 0xDB])]), {orientation: 1})
  })
  test('PNG animation and transparency flags are independent and can follow large ancillary chunks', async () => {
    await expectHeader(Bun.file('test/fixtures/red.png'), {
      animated: false,
      mayHaveAlpha: false,
    })
    const palette = chunk('PLTE', 3)
    const transparency = chunk('tRNS', 1)
    const animation = chunk('acTL', 8)
    await expectHeader(png({
      colorType: 3,
      chunks: [palette],
    }), {mayHaveAlpha: false})
    await expectHeader(png({chunks: [animation]}), {
      animated: true,
      mayHaveAlpha: false,
    })
    await expectHeader(png({
      colorType: 3,
      chunks: [chunk('iCCP', 70_000), animation, palette, transparency],
    }), {
      animated: true,
      mayHaveAlpha: true,
    })
    await expectHeader(png({chunks: [chunk('tRNS', 6)]}), {
      animated: false,
      mayHaveAlpha: true,
    })
    for (const colorType of [4, 6]) {
      await expectHeader(png({
        colorType,
        type: 'image/jpeg',
      }), {
        mediaType: 'image/png',
        mayHaveAlpha: true,
      })
    }
  })
  test('lossless WebP only hints at alpha, while VP8X declares it', async () => {
    await expectHeader(webp('VP8 '), {
      animated: false,
      mayHaveAlpha: false,
    })
    await expectHeader(webp('VP8X', 0x02), {
      animated: true,
      mayHaveAlpha: false,
    })
    await expectHeader(webp('VP8X', 0x10), {
      animated: false,
      mayHaveAlpha: true,
    })
    await expectHeader(webp('VP8L'), {
      animated: false,
      mayHaveAlpha: true,
    })
  })
  test('a truncated PNG cannot rule out transparency', async () => {
    await expectHeader(png({chunks: [chunk('tEXt', 9)]}).slice(0, 50), {mayHaveAlpha: true})
  })
})
