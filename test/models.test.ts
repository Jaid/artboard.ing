import {describe, expect, spyOn, test} from 'bun:test'

import catalog from '#src/lib/models/catalog.json'
import {catalogStore, defaultInputLimits, defaultModel, describeModel, findModel, getModel, models, parseImageCatalog, pickListedModels, refreshImageCatalog} from '#src/lib/models/index.ts'
import {mergeInputLimits} from '#src/lib/models/inputLimits.ts'
import {findModelTraits, getGptImageSize, getMuseImageSize} from '#src/lib/models/modelTraits.ts'
import {isRatioString, parseRatio} from '#src/lib/ratio.ts'

/** Meta counts each edge of a Muse Image 2.0 size rounded up to a multiple of 16. */
const fitsMuseImageBudget = (width: number, height: number) => Math.ceil(width / 16) * 16 * Math.ceil(height / 16) * 16 <= 4_608_000
describe('endpoint traits', () => {
  test('specific controls and hooks combine with the family identity, with or without a vendor', () => {
    for (const id of ['google/gemini-nano-banana-3', 'openai/gpt-image-2.6-sunburst', 'x-ai/grok-imagine-image-2.0', 'meta/muse-image-2.0']) {
      const traits = findModelTraits(id)!
      expect(traits).toEqual(findModelTraits(id.split('/')[1])!)
      expect(traits.vendor).toBeTruthy()
      expect(traits.icon?.url).toBeTruthy()
      expect(traits.ratios).toContain('1:1')
      expect(traits.ratios?.every(isRatioString)).toBe(true)
    }
    const sunburst = findModelTraits('gpt-image-2.6-sunburst')!
    const sibling = findModelTraits('gpt-image-2.6-flare')!
    expect(sibling.vendor).toBe(sunburst.vendor)
    expect(sibling.hook).toBeUndefined()
    expect(sunburst.hook).toBeFunction()
    expect(findModelTraits('gemini-nano-banana-3')?.icon).not.toEqual(findModelTraits('gemini-3.1-flash-lite-image')?.icon)
    expect(findModelTraits('unknown-model')).toBeUndefined()
  })
  test('Grok excludes ratios the proxy renders as a square', () => {
    const ratios = findModelTraits('grok-imagine-image-2.0')!.ratios!
    expect(ratios).toContain('9:20')
    for (const ratio of ['9:19.5', '19.5:9', '1:2', '2:1']) {
      expect(ratios).not.toContain(ratio)
    }
  })
  test('GPT Image sizes follow the ratio and resolution tier within OpenAI’s limits', () => {
    expect(getGptImageSize(1, '1K')).toBe('1024x1024')
    expect(getGptImageSize(1, '2K')).toBe('2048x2048')
    expect(getGptImageSize(16 / 9, '4K')).toBe('3840x2160')
    expect(getGptImageSize(9 / 16, '4K')).toBe('2160x3840')
    expect(getGptImageSize(1, 'unknown')).toBe('1024x1024')
    const traits = findModelTraits('gpt-image-2.6-sunburst')!
    for (const ratio of traits.ratios!) {
      for (const resolution of traits.controls!.resolution!) {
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
  test('Muse Image 2.0 offers ratios from 1:4 to 4:1, 10 references and no controls', () => {
    const traits = findModelTraits('meta/muse-image-2.0')
    expect(traits?.ratios?.map(parseRatio).every(aspect => aspect >= 1 / 4 && aspect <= 4)).toBe(true)
    expect(traits?.ratios).toContain('1:4')
    expect(traits?.ratios).toContain('4:1')
    expect(traits?.maxReferences).toBe(10)
    expect(traits?.controls).toBeUndefined()
  })
  test('Muse Image 2.0 sizes are the largest within Meta’s pixel budget for the ratio', () => {
    for (const ratio of [...findModelTraits('muse-image-2.0')?.ratios ?? [], '19.5:9', '1000:1414'] as const) {
      const aspect = parseRatio(ratio)
      const [width, height] = getMuseImageSize(aspect).split('x').map(Number)
      expect(Number.isInteger(width) && Number.isInteger(height)).toBe(true)
      expect(fitsMuseImageBudget(width, height)).toBe(true)
      expect(Math.abs(Math.log(width / height / aspect))).toBeLessThan(0.001)
      expect(getMuseImageSize(1 / aspect)).toBe(`${height}x${width}`)
      // One more pixel on the shorter edge, with the longer one following, is over budget.
      const shortEdge = Math.min(width, height) + 1
      expect(fitsMuseImageBudget(shortEdge, Math.round(shortEdge * Math.max(aspect, 1 / aspect)))).toBe(false)
    }
  })
})
describe('image catalog', () => {
  test('each bundled model resolves by either ID and has usable picker metadata', () => {
    expect(models.map(model => model.id)).toEqual(catalog.data.map(row => row.id))
    for (const model of models) {
      expect(findModel(model.shortId)).toBe(model)
      expect(findModel(model.id)).toBe(model)
      expect(model.icon?.url).toBeTruthy()
      expect(model.vendor).toBeTruthy()
      expect(model.title).toBeTruthy()
      expect(model.supportsRatio('1:1')).toBe(true)
      expect(model.aspectRatios.every(isRatioString)).toBe(true)
    }
  })
  test('unknown IDs fall back in the picker but remain identifiable in request captures', () => {
    const id = 'someone/unknown-model'
    expect(findModel(id)).toBeUndefined()
    expect(getModel(id)).toBe(defaultModel)
    expect(describeModel(id).title).toBe(id)
    expect(describeModel('muse-image-2.0').icon?.url).toBeTruthy()
    expect(describeModel(defaultModel.id).title).toBe(defaultModel.title)
  })
  test('a models list limits the picker to its models in its order', () => {
    expect(pickListedModels(models, [])).toBe(models)
    expect(pickListedModels(models, ['x-ai/grok-imagine-image-2.0', 'gemini-nano-banana-3', 'nope', 'grok-imagine-image-2.0']).map(model => model.id)).toEqual(['x-ai/grok-imagine-image-2.0', 'google/gemini-nano-banana-3'])
    const pinned = getModel('openai/gpt-image-2.6-sunburst')
    expect(pickListedModels(models, ['gemini-nano-banana-3', 'gpt-image-2.6-sunburst'], [pinned]).map(model => model.id)).toEqual(['openai/gpt-image-2.6-sunburst', 'google/gemini-nano-banana-3'])
  })
  test('a generic chat catalog cannot masquerade as image capabilities', () => {
    expect(() => parseImageCatalog({data: [{
      id: defaultModel.id,
      architecture: {output_modalities: ['image']},
    }]})).toThrow()
  })
  test('partial discovery overrides only live entries and honors tier preferences independently of ordering', async () => {
    using fetch = spyOn(globalThis, 'fetch')
    const other = models.find(model => model !== defaultModel)!
    const bundled = other.getRequestOptions({})
    try {
      for (const [modes, expected] of [[['transparent', 'auto', 'opaque'], 'opaque'], [['transparent', 'auto'], 'auto'], [['transparent'], 'transparent'], [[], undefined]] as const) {
        fetch.mockResolvedValueOnce(Response.json({data: [{
          id: defaultModel.id,
          supported_parameters: {
            aspect_ratio: {
              type: 'enum',
              values: ['1:1'],
            },
            resolution: {
              type: 'enum',
              values: ['1024', '2K', '1.5K'],
            },
            quality: {
              type: 'enum',
              values: ['low', 'high', 'medium', 'auto'],
            },
            background: {
              type: 'enum',
              values: modes,
            },
          },
        }]}))
        await refreshImageCatalog()
        const options = defaultModel.getRequestOptions({
          resolution: 'invalid',
          quality: 'invalid',
          background: 'invalid',
        })
        expect(options).toEqual({
          resolution: '2K',
          quality: 'high',
          ...expected ? {background: expected} : {},
        })
        expect(defaultModel.getRequestOptions({quality: 'auto'}).quality).toBe('auto')
        expect(other.getRequestOptions({})).toEqual(bundled)
        expect(other.note).toContain('snapshot')
      }
    } finally {
      fetch.mockResolvedValueOnce(new Response(null, {status: 503}))
      await refreshImageCatalog()
    }
    expect(catalogStore.state.source).toBe('snapshot')
    expect(defaultModel.aspectRatios.length).toBeGreaterThan(1)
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
})
