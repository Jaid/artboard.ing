import type {ImageRequest} from '#src/lib/imageApi.ts'

import {describe, expect, spyOn, test} from 'bun:test'

import {generateWithAiEndpoint} from '#src/lib/aiEndpoint.ts'

const image = await Bun.file('test/fixtures/red.png').bytes()
const url = `data:image/png;base64,${image.toBase64()}`
const reference = {
  type: 'image_url' as const,
  image_url: {url},
}
const endpoint = 'http://127.0.0.1:8317'
const generate = async (modelId: string, options: Partial<ImageRequest> = {}) => {
  using fetch = spyOn(globalThis, 'fetch').mockResolvedValue(Response.json({
    data: [{b64_json: image.toBase64()}],
    choices: [{message: {images: [reference]}}],
  }))
  const result = await generateWithAiEndpoint({
    endpoint,
    key: 'test-key',
    request: {
      model: modelId,
      prompt: 'A red circle',
      n: 1,
      aspect_ratio: '16:9',
      input_references: [],
      ...options,
    },
  })
  expect(await result.bytes()).toEqual(image)
  expect(result.type).toBe('image/png')
  expect(fetch).toHaveBeenCalledTimes(1)
  const [target, init] = fetch.mock.calls[0]
  expect(init?.headers).toMatchObject({authorization: 'Bearer test-key'})
  return {
    target,
    body: typeof init?.body === 'string' ? JSON.parse(init.body) as unknown : init?.body,
  }
}
describe('AI endpoint requests', () => {
  test('GPT generation sends the size and reinforces the aspect in the prompt', async () => {
    const {target, body} = await generate('gpt-image-2.6-sunburst', {
      resolution: '4K',
      quality: 'high',
    })
    expect(target).toBe(`${endpoint}/v1/images/generations`)
    expect(body).toEqual({
      model: 'gpt-image-2.6-sunburst',
      prompt: 'A red circle\n\nAspect ratio: 16:9 (landscape)',
      n: 1,
      response_format: 'b64_json',
      quality: 'high',
      size: '3840x2160',
    })
  })
  test('models without a hook receive the original controls', async () => {
    const {body} = await generate('grok-imagine-image-2.0', {
      resolution: '2K',
      quality: 'auto',
    })
    expect(body).toMatchObject({
      aspect_ratio: '16:9',
      resolution: '2K',
      quality: 'auto',
    })
  })
  test('Gemini receives interleaved chat content and a thinking level', async () => {
    const {target, body} = await generate('gemini-nano-banana-3', {
      resolution: '2K',
      quality: 'minimal',
      prompt: 'Turn [image 1] blue',
      input_references: [reference],
    })
    expect(target).toBe(`${endpoint}/v1/chat/completions`)
    expect(body).toEqual({
      model: 'gemini-nano-banana-3',
      messages: [{
        role: 'user',
        content: [{
          type: 'text',
          text: 'Turn [image 1]',
        }, reference, {
          type: 'text',
          text: ' blue',
        }],
      }],
      modalities: ['image', 'text'],
      image_config: {
        aspect_ratio: '16:9',
        image_size: '2K',
      },
      reasoning_effort: 'minimal',
    })
  })
  test('Muse edits attach original bytes and translate image labels in multipart requests', async () => {
    const {target, body} = await generate('muse-image-2.0', {
      prompt: 'Put [image 2] beside [image 1], twice [image 2]',
      input_references: [reference, reference],
    })
    expect(target).toBe(`${endpoint}/v1/images/edits`)
    if (!(body instanceof FormData)) {
      throw new TypeError('Expected a multipart edit request.')
    }
    expect(body.get('prompt')).toBe('Put @Image2 beside @Image1, twice @Image2')
    expect(body.get('size')).toBe('2848x1602')
    expect(body.has('aspect_ratio')).toBe(false)
    const files = body.getAll('image')
    expect(files).toHaveLength(2)
    for (const file of files) {
      expect(await (file as File).bytes()).toEqual(image)
    }
  })
})
