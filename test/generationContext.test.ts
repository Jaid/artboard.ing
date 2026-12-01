import type {GenerationContext} from '#src/lib/generationContext.ts'
import type {CanvasJob, GenerationEvidence} from '#src/lib/state.ts'

import {describe, expect, test} from 'bun:test'

import {assets} from '#src/lib/assets.ts'
import {findContextMatch, isSameContext, isSameImage} from '#src/lib/generationContext.ts'
import {withAddedRevision} from '#src/lib/revisions.ts'

import {createEvidence, createLayer, createRect} from './lib/fixtures.ts'

/** Registers an image with the given bytes; the registry is shared, so every test needs its own IDs. */
const addImage = (id: string, bytes: ReadonlyArray<number>, width = 64, height = 48) => assets.add(new Blob([new Uint8Array(bytes)], {type: 'image/webp'}), {
  bitmap: {close() {}} as ImageBitmap,
  width,
  height,
}, id)
const rect = createRect(200, 100, 50, 50)
const context = (extra: Partial<GenerationContext> = {}): GenerationContext => ({
  rect,
  compiledPrompt: 'Put [image 2] on [image 1]',
  canvasAssetId: 'context-canvas',
  referenceAssetIds: ['context-reference'],
  ...extra,
})
const evidence = (id: string, extra: Partial<GenerationEvidence> = {}) => createEvidence(id, {
  frame: rect,
  compiledPrompt: 'Put [image 2] on [image 1]',
  canvasAssetId: 'layer-canvas',
  referenceAssetIds: ['layer-reference'],
  ...extra,
})
const generated = (id: string, extra: Partial<GenerationEvidence> = {}) => createLayer(id, {
  assetId: `out-${id}`,
  kind: 'generated',
  rect,
  evidence: evidence(id, extra),
})
const job = (id: string, extra: Partial<CanvasJob> = {}): CanvasJob => ({
  id,
  controller: new AbortController,
  modelId: 'google/gemini-nano-banana-2.1',
  prompt: 'Put ![1] on ![0]',
  startedAt: 0,
  status: 'running',
  target: 'canvas',
  layerId: `layer-${id}`,
  rect,
  ...extra,
})
/** the layer a generation with the given context lands in */
const findLayerId = async (...parameters: Parameters<typeof findContextMatch>) => {
  const match = await findContextMatch(...parameters)
  return match?.layerId
}
await Promise.all([addImage('context-canvas', [1, 2, 3, 4]), addImage('layer-canvas', [1, 2, 3, 4]), addImage('other-canvas', [1, 2, 3, 5]), addImage('context-reference', [9, 8, 7]), addImage('layer-reference', [9, 8, 7]), addImage('wide-canvas', [1, 2, 3, 4], 96)])
describe('generation context', () => {
  test('images count as the same when their bytes are, no matter their IDs', async () => {
    expect(await isSameImage('context-canvas', 'layer-canvas')).toBe(true)
    expect(await isSameImage('context-canvas', 'other-canvas')).toBe(false)
    expect(await isSameImage('context-canvas', 'wide-canvas')).toBe(false)
    expect(await isSameImage(undefined, undefined)).toBe(true)
    expect(await isSameImage('context-canvas', undefined)).toBe(false)
    // An image that is not loaded cannot be compared.
    expect(await isSameImage('context-canvas', 'missing')).toBe(false)
  })
  test('the prompt as sent, every input image and the frame have to match', async () => {
    const reference = context({
      canvasAssetId: 'layer-canvas',
      referenceAssetIds: ['layer-reference'],
    })
    expect(await isSameContext(context(), reference)).toBe(true)
    expect(await isSameContext(context({compiledPrompt: 'Put [image 2] under [image 1]'}), reference)).toBe(false)
    expect(await isSameContext(context({canvasAssetId: 'other-canvas'}), reference)).toBe(false)
    expect(await isSameContext(context({canvasAssetId: undefined}), reference)).toBe(false)
    expect(await isSameContext(context({referenceAssetIds: []}), reference)).toBe(false)
    expect(await isSameContext(context({rect: createRect(200, 100, 51, 50)}), reference)).toBe(false)
  })
  test('a generation joins the layer with the very same context and takes over its captured images', async () => {
    const match = await findContextMatch(context(), [createLayer('base'), generated('first')], [])
    expect(match).toEqual({
      layerId: 'first',
      context: {
        rect,
        compiledPrompt: 'Put [image 2] on [image 1]',
        canvasAssetId: 'layer-canvas',
        referenceAssetIds: ['layer-reference'],
      },
    })
    // Another canvas inside the frame, like a visible earlier result, makes it a generation of its own.
    expect(await findContextMatch(context({canvasAssetId: 'other-canvas'}), [generated('first')], [])).toBeUndefined()
    // So does another place, even with the very same inputs.
    expect(await findContextMatch(context(), [{
      ...generated('first'),
      rect: createRect(200, 100),
    }], [])).toBeUndefined()
  })
  test('hidden layers and revisions that are not shown count, and the topmost layer wins', async () => {
    const hidden = {
      ...generated('hidden'),
      visible: false,
    }
    expect(await findLayerId(context(), [hidden], [])).toBe('hidden')
    const rerolled = withAddedRevision(generated('rerolled'), {
      assetId: 'out-later',
      evidence: evidence('later', {compiledPrompt: 'Something else'}),
    })
    expect(await findLayerId(context(), [rerolled], [])).toBe('rerolled')
    expect(await findLayerId(context(), [generated('lower'), createLayer('import', {rect}), generated('upper')], [])).toBe('upper')
  })
  test('shots on their way to a layer can be joined once their inputs are known', async () => {
    const inputs = {
      compiledPrompt: 'Put [image 2] on [image 1]',
      canvasAssetId: 'layer-canvas',
      referenceAssetIds: ['layer-reference'],
    }
    expect(await findContextMatch(context(), [], [job('preparing')])).toBeUndefined()
    expect(await findLayerId(context(), [], [job('preparing'), job('sent', {inputs})])).toBe('layer-sent')
    expect(await findLayerId(context(), [], [job('failed', {
      inputs,
      status: 'failed',
    })])).toBe('layer-failed')
    expect(await findContextMatch(context(), [], [job('elsewhere', {
      inputs,
      rect: createRect(10, 10),
    })])).toBeUndefined()
    // A landed layer takes precedence over shots that are still running.
    expect(await findLayerId(context(), [generated('landed')], [job('sent', {inputs})])).toBe('landed')
  })
})
