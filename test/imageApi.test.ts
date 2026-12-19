import {describe, expect, test} from 'bun:test'

import {fitWithinLimits} from '#src/lib/image.ts'
import {maxImageResponseBytes, readBoundedBody, readImageResult, validateImageRequest} from '#src/lib/imageApi.ts'
import {defaultModel, getModel} from '#src/lib/models/index.ts'

const encoder = new TextEncoder
const request = {
  model: defaultModel.id,
  prompt: 'Make a change',
  aspect_ratio: '1:1',
  resolution: '1K',
  input_references: [{
    type: 'image_url' as const,
    image_url: {url: 'data:image/png;base64,AAAA'},
  }],
}
describe('Image API requests', () => {
  test('aliases are normalized and extra provider fields are discarded', () => {
    const parsed = validateImageRequest({
      ...request,
      model: defaultModel.shortId,
      n: 99,
      messages: ['wrong endpoint'],
      tools: ['unsafe extra'],
      secret: 'not forwarded',
    })
    expect(parsed).toEqual({
      ...request,
      n: 1,
    })
  })
  test('remote input URLs are rejected', () => {
    expect(() => validateImageRequest({
      ...request,
      input_references: [{
        type: 'image_url',
        image_url: {url: 'https://example.invalid/private'},
      }],
    })).toThrow('embedded')
  })
  test('the reference limit is inclusive and exceeding it never silently discards images', () => {
    const model = getModel('x-ai/grok-imagine-image-2.0')
    const validate = (length: number) => validateImageRequest({
      ...request,
      model: model.id,
      input_references: Array.from({length}, () => request.input_references[0]),
    })
    expect(validate(model.maxReferences).input_references).toHaveLength(model.maxReferences)
    expect(() => validate(model.maxReferences + 1)).toThrow('at most')
  })
  test('unsupported model, ratio, resolution, quality and background fail explicitly', () => {
    for (const change of [{model: 'unknown'}, {aspect_ratio: '0:1'}, {resolution: 'unknown'}, {quality: 'imaginary'}, {background: 'imaginary'}]) {
      expect(() => validateImageRequest({
        ...request,
        ...change,
      })).toThrow()
    }
  })
  test('a background is sent only to models that offer it', () => {
    expect(validateImageRequest({
      ...request,
      model: 'google/gemini-nano-banana-3',
      background: 'transparent',
    }).background).toBe('transparent')
    expect(() => validateImageRequest({
      ...request,
      model: 'x-ai/grok-imagine-image-2.0',
      resolution: '2K',
      background: 'transparent',
    })).toThrow('Unsupported background')
  })
})
describe('Image API responses', () => {
  test('a chat completion is not accepted', () => {
    expect(() => readImageResult(encoder.encode('{"choices":[]}'))).toThrow('no generated image')
  })
  test('a 16:9 Nano Banana 3 generation fits both the 8K pixel and response budgets', () => {
    const size = {
      width: 10_880,
      height: 6120,
    }
    expect(validateImageRequest({
      ...request,
      aspect_ratio: '16:9',
      resolution: '8K',
    }).resolution).toBe('8K')
    expect(fitWithinLimits(size)).toEqual(size)
    expect(maxImageResponseBytes).toBeGreaterThan(Math.ceil(size.width * size.height * 4 / 3) * 4)
  })
  test('the image of an answer is decoded straight from its bytes, wherever its key is and however it is spaced', async () => {
    const image = crypto.getRandomValues(new Uint8Array(3000))
    for (const json of [
      JSON.stringify({
        data: [{
          b64_json: image.toBase64(),
          media_type: 'image/webp',
        }],
        usage: {cost: 0.03},
      }),
      `{"usage": {"cost": 0.03}, "data": [{"media_type": "image/webp", "b64_json" :\n "${image.toBase64()}"}]}`,
    ]) {
      const {blob, cost} = readImageResult(encoder.encode(json))
      expect(await blob.bytes()).toEqual(image)
      expect(blob.type).toBe('image/webp')
      expect(cost).toBe(0.03)
    }
  })
  test('an answer whose base64 is escaped is parsed the usual way', async () => {
    const image = Uint8Array.of(0xFB, 0xFF, 0xBF)
    const {blob} = readImageResult(encoder.encode(String.raw`{"data":[{"b64_json":"+\/+\/"}]}`))
    expect(await blob.bytes()).toEqual(image)
  })
  test('invalid or empty base64 is refused', () => {
    for (const value of ['AQ!D', 'AQ==AQID', '']) {
      expect(() => readImageResult(encoder.encode(JSON.stringify({data: [{b64_json: value}]})))).toThrow('invalid image data')
    }
  })
  test('a large padded image spans multiple chunks without losing or appending bytes', async () => {
    const image = new Uint8Array(4_000_001)
    image.fill(0xAB)
    image.set([1, 2, 3], image.length - 3)
    const response = Response.json({data: [{b64_json: image.toBase64()}]})
    const {blob} = readImageResult(await readBoundedBody(response, maxImageResponseBytes))
    expect(await blob.bytes()).toEqual(image)
  })
  test('streamed chunks can fill the response budget exactly', async () => {
    const stream = new ReadableStream({
      start(controller) {
        controller.enqueue(Uint8Array.of(1, 2))
        controller.enqueue(Uint8Array.of(3))
        controller.close()
      },
    })
    expect(await readBoundedBody(new Response(stream), 3)).toEqual(Uint8Array.of(1, 2, 3))
  })
  test('oversized streamed bodies are canceled', async () => {
    let canceled = false
    const stream = new ReadableStream({
      pull(controller) {
        controller.enqueue(new Uint8Array(6))
      },
      cancel() {
        canceled = true
      },
    })
    await expect(readBoundedBody(new Response(stream), 10)).rejects.toThrow('size limit')
    expect(canceled).toBe(true)
  })
})
