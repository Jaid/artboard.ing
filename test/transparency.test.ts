import {describe, expect, test} from 'bun:test'

import {defaultBackdrop, normalizeBackdrop} from '#src/lib/backdrop.ts'
import {hasTranslucentPixel} from '#src/lib/transparency/scan.ts'

const rgba = (...alphas: Array<number>) => new Uint8ClampedArray(alphas.flatMap(alpha => [10, 20, 30, alpha]))
describe('transparency', () => {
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
