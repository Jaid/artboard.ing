import {describe, expect, test} from 'bun:test'

import {fitWithinLimits, MAX_PIXELS} from '#src/lib/image.ts'
import {base64PartLength, decodeBase64Parts, maxImageResponseBytes, parseImageResult, readBoundedBody, readImageResult, validateImageRequest} from '#src/lib/imageApi.ts'
import catalog from '#src/lib/models/catalog.json'
import {defaultInputLimits, defaultModel, describeModel, findModel, getModel, ImageModel, models, parseImageCatalog, pickListedModels} from '#src/lib/models/index.ts'
import {mergeInputLimits} from '#src/lib/models/inputLimits.ts'
import {findModelTraits, getGptImageSize, getMuseImageSize, modelTraits} from '#src/lib/models/modelTraits.ts'
import {isRatioString, parseRatio} from '#src/lib/ratio.ts'

const encoder = new TextEncoder
const findEndpointRatios = (modelId: string) => findModelTraits(modelId)?.ratios
/** Meta counts each edge of a Muse Image 2.0 size rounded up to a multiple of 16. */
const fitsMuseImageBudget = (width: number, height: number) => Math.ceil(width / 16) * 16 * Math.ceil(height / 16) * 16 <= 4_608_000
const request = {
  model: models[0].id,
  prompt: 'Make a change',
  aspect_ratio: '1:1',
  resolution: '1K',
  input_references: [{
    type: 'image_url',
    image_url: {url: 'data:image/png;base64,AAAA'},
  }],
}
describe('models', () => {
  test('Nano Banana 3 endpoint ratios resolve with or without vendor prefix', () => {
    const ratios = ['1:1', '1:4', '1:8', '2:3', '3:2', '3:4', '4:1', '4:3', '4:5', '5:4', '8:1', '9:16', '16:9', '21:9'] as const
    expect(findEndpointRatios('gemini-nano-banana-3')).toEqual(ratios)
    expect(findEndpointRatios('google/gemini-nano-banana-3')).toEqual(ratios)
    expect(findEndpointRatios('gemini-nano-banana-2.1')).toBeUndefined()
    expect(findEndpointRatios('gemini-3.1-flash-image')).toBeUndefined()
    expect(findEndpointRatios('gemini-3.1-flash-lite-image')).toBeUndefined()
  })
  test('Nano Banana 3 offers every resolution and the thinking levels that differ', () => {
    expect(findModelTraits('gemini-nano-banana-3')?.controls).toEqual({
      resolution: ['1K', '2K', '4K', '8K'],
      quality: ['minimal', 'high'],
    })
    expect(findModelTraits('gemini-nano-banana-3')?.hook?.({quality: 'minimal'}, {quality: 'minimal'})).toEqual({reasoning_effort: 'minimal'})
  })
  test('Nano Banana 3 offers 8K, whose answers keep their very bytes within the decoding limit', () => {
    const nanoBanana = getModel('google/gemini-nano-banana-3')
    expect(nanoBanana.resolutions).toEqual(['1K', '2K', '4K', '8K'])
    expect(nanoBanana.getRequestOptions({resolution: '8K'}).resolution).toBe('8K')
    expect(validateImageRequest({
      ...request,
      model: nanoBanana.id,
      resolution: '8K',
    }).resolution).toBe('8K')
    // 10,880 × 6,120 px, as Nano Banana 3 answered at 8K for 16:9 on 2026-12-10
    expect(10_880 * 6120).toBeLessThanOrEqual(MAX_PIXELS)
    expect(fitWithinLimits({
      width: 10_880,
      height: 6120,
    })).toEqual({
      width: 10_880,
      height: 6120,
    })
  })
  test('Grok Imagine Image 2.0 exposes only ratios verified through CLIProxyAPI', () => {
    const ratios = ['1:1', '3:4', '4:3', '9:16', '16:9', '2:3', '3:2', '9:20', '20:9'] as const
    expect(findEndpointRatios('grok-imagine-image-2.0')).toEqual(ratios)
    expect(findEndpointRatios('x-ai/grok-imagine-image-2.0')).toEqual(ratios)
    expect(findEndpointRatios('grok-imagine-image-2.1')).toBeUndefined()
  })
  test('GPT Image 2.6 Sunburst has explicit endpoint ratios with either ID form', () => {
    const ratios = ['1:1', '3:4', '4:3', '9:16', '16:9', '2:3', '3:2', '4:5', '5:4', '1:2', '2:1', '9:21', '21:9', '1:3', '3:1'] as const
    expect(findEndpointRatios('gpt-image-2.6-sunburst')).toEqual(ratios)
    expect(findEndpointRatios('openai/gpt-image-2.6-sunburst')).toEqual(ratios)
    expect(findEndpointRatios('gpt-image-2.6-flare')).toBeUndefined()
  })
  test('GPT Image 2.6 Sunburst offers resolution and quality controls', () => {
    expect(findModelTraits('gpt-image-2.6-sunburst')?.controls).toEqual({
      resolution: ['1K', '2K', '4K'],
      quality: ['auto', 'low', 'medium', 'high', 'xhigh', 'max'],
    })
  })
  test('GPT Image sizes follow the ratio and resolution tier within OpenAI’s limits', () => {
    expect(getGptImageSize(1, '1K')).toBe('1024x1024')
    expect(getGptImageSize(1, '2K')).toBe('2048x2048')
    expect(getGptImageSize(16 / 9, '4K')).toBe('3840x2160')
    expect(getGptImageSize(9 / 16, '4K')).toBe('2160x3840')
    expect(getGptImageSize(1, 'unknown')).toBe('1024x1024')
    for (const ratio of findModelTraits('gpt-image-2.6-sunburst')?.ratios ?? []) {
      for (const resolution of ['1K', '2K', '4K']) {
        const [width, height] = getGptImageSize(parseRatio(ratio), resolution).split('x').map(Number)
        expect(width % 16).toBe(0)
        expect(height % 16).toBe(0)
        expect(Math.max(width, height)).toBeLessThanOrEqual(3840)
        expect(width * height).toBeGreaterThanOrEqual(655_360)
        expect(width * height).toBeLessThanOrEqual(8_294_400)
        expect(Math.abs(Math.log(width / height / parseRatio(ratio)))).toBeLessThan(0.02)
      }
    }
  })
  test('Grok Imagine 2.0 offers the endpoint’s resolutions and qualities', () => {
    expect(findModelTraits('x-ai/grok-imagine-image-2.0')?.controls).toEqual({
      resolution: ['1K', '2K'],
      quality: ['auto', 'low', 'medium'],
    })
  })
  test('Muse Image 2.0 offers ratios from 1:4 to 4:1, 10 references and no controls', () => {
    const traits = findModelTraits('meta/muse-image-2.0')
    expect(traits?.ratios?.map(parseRatio).every(aspect => aspect >= 1 / 4 && aspect <= 4)).toBe(true)
    expect(traits?.ratios).toContain('1:4')
    expect(traits?.ratios).toContain('4:1')
    expect(traits?.maxReferences).toBe(10)
    expect(traits?.controls).toBeUndefined()
  })
  test('Muse Image 2.0 sizes are the largest within Meta’s pixel budget for the ratio', () => {
    // verified through CLIProxyAPI on 2026-12-17
    expect(getMuseImageSize(1)).toBe('2144x2144')
    expect(getMuseImageSize(16 / 9)).toBe('2848x1602')
    expect(getMuseImageSize(9 / 16)).toBe('1602x2848')
    expect(getMuseImageSize(4)).toBe('4288x1072')
    expect(getMuseImageSize(4 / 3)).toBe('2475x1856')
    for (const ratio of [...findModelTraits('muse-image-2.0')?.ratios ?? [], '19.5:9', '1000:1414'] as const) {
      const aspect = parseRatio(ratio)
      const [width, height] = getMuseImageSize(aspect).split('x').map(Number)
      expect(Number.isInteger(width) && Number.isInteger(height)).toBe(true)
      expect(fitsMuseImageBudget(width, height)).toBe(true)
      expect(Math.abs(Math.log(width / height / aspect))).toBeLessThan(0.001)
      // Inverting the aspect swaps the edges.
      expect(getMuseImageSize(1 / aspect)).toBe(`${height}x${width}`)
      // One more pixel on the shorter edge, with the longer one following, is over budget.
      const shortEdge = Math.min(width, height) + 1
      expect(fitsMuseImageBudget(shortEdge, Math.round(shortEdge * Math.max(aspect, 1 / aspect)))).toBe(false)
    }
  })
  test('the Muse Image 2.0 hook sends the largest size and names input images like Meta', () => {
    expect(findModelTraits('muse-image-2.0')?.hook?.({
      model: 'muse-image-2.0',
      prompt: 'Put [image 2] next to this witch [image 1], twice [image 2].',
      aspect_ratio: '3:2',
      resolution: '2K',
      quality: 'high',
    }, {aspectRatio: '3:2'})).toEqual({
      model: 'muse-image-2.0',
      prompt: 'Put @Image2 next to this witch @Image1, twice @Image2.',
      size: '2616x1744',
    })
  })
  test('every trait pattern matches its model with and without vendor prefix', () => {
    for (const traits of modelTraits) {
      // Family patterns have wildcards after the optional vendor prefix.
      if (traits.pattern.includes('*', 5)) {
        continue
      }
      const id = traits.pattern.replace('{,*/}', '')
      expect(findModelTraits(id)?.pattern).toBe(traits.pattern)
      expect(findModelTraits(`vendor/${id}`)?.pattern).toBe(traits.pattern)
    }
  })
  test('matching traits merge, the most specific entry winning per field', () => {
    const sunburst = findModelTraits('gpt-image-2.6-sunburst')
    expect(sunburst?.title).toBe('GPT Image 2.6 Sunburst')
    expect(sunburst?.vendor).toBe('OpenAI')
    expect(sunburst?.icon?.monochrome).toBe(true)
    expect(findModelTraits('gpt-image-2.6-flare')?.title).toBeUndefined()
    expect(findModelTraits('gpt-image-2.6-flare')?.vendor).toBe('OpenAI')
    expect(findModelTraits('gemini-nano-banana-3')?.vendor).toBe('Google')
    expect(findModelTraits('gemini-nano-banana-3')?.icon).not.toEqual(findModelTraits('gemini-3.1-flash-lite-image')?.icon)
    expect(findModelTraits('muse-image-2.0')?.vendor).toBe('Meta')
    expect(findModelTraits('muse-image-1.0')?.title).toBe('Muse Image 1.0')
    expect(findModelTraits('muse-image-1.0')?.hook).toBeUndefined()
    expect(findModelTraits('unknown-model')).toBeUndefined()
  })
  test('every catalog model has a vendor and an icon from its traits', () => {
    for (const model of models) {
      expect(model.icon?.url).toBeString()
      expect(model.vendor).toBe(findModelTraits(model.shortId)!.vendor!)
    }
    expect(getModel('google/gemini-nano-banana-3').title).toBe('Nano Banana 3')
    expect(getModel('google/gemini-3.1-flash-lite-image').title).toBe('Gemini Flash Lite')
  })
  test('the picker includes every model in the bundled image catalog', () => {
    expect(models.map(model => model.id)).toEqual(catalog.data.map(row => row.id))
  })
  test('a generic chat catalog cannot masquerade as image capabilities', () => {
    expect(() => parseImageCatalog({data: [{
      id: models[0].id,
      architecture: {output_modalities: ['image']},
    }]})).toThrow()
  })
  test('Nano Banana 3 is the default', () => {
    expect(defaultModel.id).toBe('google/gemini-nano-banana-3')
    expect(getModel(undefined).title).toBe('Nano Banana 3')
  })
  test('retired models are no longer offered', () => {
    for (const id of ['google/gemini-nano-banana-2.1', 'google/gemini-3.1-flash-image']) {
      expect(findModel(id)).toBeUndefined()
      expect(getModel(id)).toBe(defaultModel)
    }
  })
  test('models resolve with or without vendor prefix', () => {
    expect(findModel('gemini-nano-banana-3')?.id).toBe('google/gemini-nano-banana-3')
    expect(findModel('gpt-image-2.6-sunburst')?.id).toBe('openai/gpt-image-2.6-sunburst')
    expect(findModel('nope')).toBeUndefined()
    expect(getModel('nope')).toBe(defaultModel)
  })
  test('a models list limits the picker to its models in its order', () => {
    expect(pickListedModels(models, [])).toBe(models)
    expect(pickListedModels(models, ['x-ai/grok-imagine-image-2.0', 'gemini-nano-banana-3', 'nope', 'grok-imagine-image-2.0']).map(model => model.id)).toEqual(['x-ai/grok-imagine-image-2.0', 'google/gemini-nano-banana-3'])
    const pinned = getModel('openai/gpt-image-2.6-sunburst')
    expect(pickListedModels(models, ['gemini-nano-banana-3', 'gpt-image-2.6-sunburst'], [pinned]).map(model => model.id)).toEqual(['openai/gpt-image-2.6-sunburst', 'google/gemini-nano-banana-3'])
  })
  test('any model ID can be described, offered or not', () => {
    expect(describeModel('google/gemini-nano-banana-3').title).toBe('Nano Banana 3')
    expect(describeModel('google/gemini-nano-banana-2.1').title).toBe('Nano Banana 2.1')
    expect(describeModel('google/gemini-nano-banana-2.1').icon).toEqual(describeModel('google/gemini-nano-banana-3').icon)
    expect(describeModel('google/gemini-3.1-flash-image').title).toBe('Gemini 3.1 Flash Image')
    expect(describeModel('gpt-image-2.6-sunburst').title).toBe('GPT Image 2.6 Sunburst')
    expect(describeModel('gpt-image-2.6-sunburst').icon?.monochrome).toBe(true)
    expect(describeModel('muse-image-1.0').title).toBe('Muse Image 1.0')
    expect(describeModel('muse-image-1.0').icon).toEqual(describeModel('muse-image-2.0').icon)
    expect(describeModel('muse-image-2.0').title).toBe('Muse Image 2.0')
    expect(describeModel('muse-image-2.0').icon?.url).toBeString()
    expect(describeModel('someone/unknown-model')).toEqual({
      title: 'someone/unknown-model',
      icon: undefined,
    })
  })
  test('every model supports 1:1 and only valid ratios', () => {
    for (const model of models) {
      expect(model.supportsRatio('1:1')).toBe(true)
      expect(model.aspectRatios.every(isRatioString)).toBe(true)
    }
  })
  test('each control defaults to its highest available tier, and the background to opaque', () => {
    expect(getModel('google/gemini-nano-banana-3').getRequestOptions({})).toEqual({
      resolution: '8K',
      background: 'opaque',
    })
    expect(getModel('openai/gpt-image-2.6-sunburst').getRequestOptions({})).toEqual({
      quality: 'max',
      background: 'opaque',
    })
    expect(getModel('black-forest-labs/flux-3-1-image').getRequestOptions({})).toEqual({
      resolution: '4K',
      quality: 'high',
    })
    expect(getModel('bytedance-seed/seedream-5-0-lite').getRequestOptions({})).toEqual({resolution: '4K'})
    expect(getModel('google/gemini-3.1-flash-lite-image').getRequestOptions({})).toEqual({resolution: '1K'})
  })
  test('request options only contain supported values', () => {
    expect(getModel('x-ai/grok-imagine-image-2.0').getRequestOptions({
      resolution: '4K',
      quality: 'max',
    })).toEqual({
      resolution: '2K',
      quality: 'medium',
    })
    expect(getModel('openai/gpt-image-2.6-sunburst').getRequestOptions({quality: 'high'}).quality).toBe('high')
    expect(getModel('openai/gpt-image-2.6-sunburst').getRequestOptions({quality: 'auto'}).quality).toBe('auto')
  })
  test('models whose OpenRouter capabilities list background modes offer them', () => {
    const nanoBanana = getModel('google/gemini-nano-banana-3')
    expect(catalog.data.find(row => row.id === nanoBanana.id)?.supported_parameters.background?.values).toEqual(['auto', 'transparent', 'opaque'])
    expect(nanoBanana.backgrounds).toEqual(['auto', 'transparent', 'opaque'])
    expect(nanoBanana.getRequestOptions({background: 'transparent'}).background).toBe('transparent')
    expect(nanoBanana.getRequestOptions({background: 'auto'}).background).toBe('auto')
    expect(nanoBanana.getRequestOptions({background: 'imaginary'}).background).toBe('opaque')
    const grok = getModel('x-ai/grok-imagine-image-2.0')
    expect(grok.backgrounds).toEqual([])
    expect(grok.defaultBackground).toBe('')
    expect(grok.getRequestOptions({background: 'transparent'})).not.toHaveProperty('background')
  })
  test('input images may take what every provider takes, unless the model documents less', () => {
    expect(getModel('google/gemini-nano-banana-3').inputLimits).toEqual(defaultInputLimits)
    expect(defaultInputLimits.totalBytes).toBeLessThanOrEqual(30_000_000)
    expect(getModel('bytedance-seed/seedream-5-0-pro').inputLimits).toEqual({
      ...defaultInputLimits,
      maxPixels: 36_000_000,
      minEdge: 15,
    })
    expect(getModel('black-forest-labs/flux-3-1-image').inputLimits).toEqual({
      ...defaultInputLimits,
      maxPixels: 16_777_216,
      minEdge: 256,
    })
  })
  test('discovery declares the input image limits of a model, ignoring unusable ones', () => {
    const [entry] = parseImageCatalog({data: [{
      ...catalog.data.find(row => row.id === 'black-forest-labs/flux-3-1-image'),
      supported_parameters: {
        aspect_ratio: {
          type: 'enum',
          values: ['1:1'],
        },
        input_references: {
          type: 'range',
          min: 0,
          max: 10,
          min_edge: 512,
          max_pixels: -1,
        },
      },
    }]})
    expect(entry.supported_parameters.input_references).toEqual({
      type: 'range',
      min: 0,
      max: 10,
      min_edge: 512,
    })
  })
  test('limits that are left out or undefined do not replace others', () => {
    expect(mergeInputLimits(defaultInputLimits, {maxPixels: 1000}, undefined, {
      maxPixels: undefined,
      minEdge: 20,
    })).toEqual({
      ...defaultInputLimits,
      maxPixels: 1000,
      minEdge: 20,
    })
  })
  test('the default background is opaque, else auto, else whatever the model offers first', () => {
    class BackgroundModel extends ImageModel {
      aspectRatios = ['1:1'] as const
      icon = undefined
      id = 'test/background'
      maxReferences = 0
      note = ''
      qualities = []
      resolutions = []
      title = 'Background'
      vendor = 'Test'
      constructor(readonly backgrounds: ReadonlyArray<string>) {
        super()
      }
    }
    const getDefault = (backgrounds: ReadonlyArray<string>) => {
      const model = new BackgroundModel(backgrounds)
      return model.defaultBackground
    }
    expect(getDefault(['transparent', 'opaque'])).toBe('opaque')
    expect(getDefault(['auto', 'opaque'])).toBe('opaque')
    expect(getDefault(['transparent', 'auto'])).toBe('auto')
    expect(getDefault(['transparent'])).toBe('transparent')
    expect(getDefault([])).toBe('')
  })
})
describe('Image API requests', () => {
  test('aliases are normalized and extra provider fields are discarded', () => {
    const parsed = validateImageRequest({
      ...request,
      model: 'gemini-nano-banana-3',
      n: 99,
      messages: ['wrong endpoint'],
      tools: ['unsafe extra'],
      secret: 'not forwarded',
    })
    expect(parsed.model).toBe('google/gemini-nano-banana-3')
    expect(parsed.n).toBe(1)
    expect(Object.keys(parsed).toSorted((a, b) => a.localeCompare(b))).toEqual(['aspect_ratio', 'input_references', 'model', 'n', 'prompt', 'resolution'])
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
  test('too many references are rejected rather than silently discarded', () => {
    expect(() => validateImageRequest({
      ...request,
      model: 'x-ai/grok-imagine-image-2.0',
      input_references: Array.from({length: 6}, () => request.input_references[0]),
    })).toThrow('at most 5')
  })
  test('unsupported model, ratio, resolution, quality and background fail explicitly', () => {
    for (const change of [{model: 'unknown'}, {aspect_ratio: '0:1'}, {resolution: '8K'}, {quality: 'imaginary'}, {background: 'imaginary'}]) {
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
  test('decodes the returned image bytes and reads the reported cost', async () => {
    const {blob, cost} = parseImageResult({
      data: [{
        b64_json: 'AQID',
        media_type: 'image/webp',
      }],
      usage: {cost: 0.03},
    })
    expect(await blob.bytes()).toEqual(Uint8Array.of(1, 2, 3))
    expect(blob.type).toBe('image/webp')
    expect(cost).toBe(0.03)
  })
  test('a chat completion is not accepted', () => {
    expect(() => parseImageResult({choices: [{message: {images: []}}]})).toThrow()
  })
  test('an answer may carry an 8K PNG', () => {
    // An uncompressed RGBA image of 10,880 × 6,120 px, the size Nano Banana 3 answers at 8K for 16:9, is the most such a PNG takes.
    expect(maxImageResponseBytes).toBeGreaterThan(Math.ceil(10_880 * 6120 * 4 / 3) * 4)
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
    expect(image.toBase64()).toBe('+/+/')
    const {blob} = readImageResult(encoder.encode(String.raw`{"data":[{"b64_json":"+\/+\/"}]}`))
    expect(await blob.bytes()).toEqual(image)
  })
  test('invalid or empty base64 is refused', () => {
    for (const value of ['AQ!D', 'AQ==AQID', '']) {
      expect(() => readImageResult(encoder.encode(JSON.stringify({data: [{b64_json: value}]})))).toThrow('invalid image data')
    }
  })
  test('base64 is decoded in parts, and only the last one may end in padding', () => {
    const image = crypto.getRandomValues(new Uint8Array(1000))
    const encoded = encoder.encode(image.toBase64())
    expect(decodeBase64Parts(encoded, 8)).toEqual(image)
    expect(decodeBase64Parts(encoded, base64PartLength)).toEqual(image)
    expect(() => decodeBase64Parts(encoder.encode('AQ==AQID'), 4)).toThrow('invalid image data')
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
