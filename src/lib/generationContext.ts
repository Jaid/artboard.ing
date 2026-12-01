import type {Rect} from './geometry.ts'
import type {GenerationInputs, Job, Layer} from './state.ts'

import {assets} from './assets.ts'
import {getRevisions} from './revisions.ts'

/**
 * Everything a canvas generation depends on besides the model and its settings: the prompt as the model receives it, the input images – the canvas inside the frame included – and the frame its result lands in.
 * Generations with the very same context are takes on the same request, so they share a layer.
 */
export type GenerationContext = GenerationInputs & {rect: Rect}

/** a generated layer, or shots still on their way to one, with a given context */
export type ContextMatch = {
  context: GenerationContext
  layerId: string
}

/** results of byte comparisons by pair of asset IDs; assets are immutable, so a result holds until one of them is freed */
const comparisons = new Map<string, Promise<boolean>>
assets.subscribeRelease(id => {
  for (const key of comparisons.keys()) {
    if (key.split('|').includes(id)) {
      comparisons.delete(key)
    }
  }
})
const sameBytes = async (a: Blob, b: Blob) => {
  if (a === b) {
    return true
  }
  if (a.size !== b.size || a.type !== b.type) {
    return false
  }
  const [first, second] = await Promise.all([a.bytes(), b.bytes()])
  for (const [index, element] of first.entries()) {
    if (element !== second[index]) {
      return false
    }
  }
  return true
}
/** Whether two images are the very same file; both absent counts as equal. A freshly rendered canvas encodes to the same bytes as long as the canvas inside the frame looks the same. */
export const isSameImage = async (a: string | undefined, b: string | undefined) => {
  if (a === b) {
    return true
  }
  const first = a === undefined ? undefined : assets.get(a)
  const second = b === undefined ? undefined : assets.get(b)
  if (!first || !second) {
    return false
  }
  if (first.width !== second.width || first.height !== second.height) {
    return false
  }
  const key = first.id < second.id ? `${first.id}|${second.id}` : `${second.id}|${first.id}`
  let comparison = comparisons.get(key)
  if (!comparison) {
    // An unreadable image never matches, so the generation simply gets a layer of its own.
    comparison = sameBytes(first.blob, second.blob).catch(() => false)
    comparisons.set(key, comparison)
  }
  return comparison
}

const isSameRect = (a: Rect, b: Rect) => a.x === b.x && a.y === b.y && a.width === b.width && a.height === b.height

/** Whether two generations have the very same context. The cheap checks come first, so the images are only compared when everything else matches. */
export const isSameContext = async (a: GenerationContext, b: GenerationContext) => {
  if (!isSameRect(a.rect, b.rect) || a.compiledPrompt !== b.compiledPrompt || a.referenceAssetIds.length !== b.referenceAssetIds.length || a.canvasAssetId === undefined !== (b.canvasAssetId === undefined)) {
    return false
  }
  const images = await Promise.all([isSameImage(a.canvasAssetId, b.canvasAssetId), ...a.referenceAssetIds.map((id, position) => isSameImage(id, b.referenceAssetIds[position]))])
  return images.every(Boolean)
}

const getContext = (inputs: GenerationInputs, rect: Rect): GenerationContext => ({
  rect,
  compiledPrompt: inputs.compiledPrompt,
  canvasAssetId: inputs.canvasAssetId,
  referenceAssetIds: inputs.referenceAssetIds,
})

/**
 * Finds what a generation with the given context joins: a generated layer in the same place with a revision of the very same context, the topmost one if there are several, or else shots that have not landed yet.
 * A hidden layer counts too; while it is visible inside the frame, the canvas input differs, so a generation there patches it instead.
 */
export async function findContextMatch(context: GenerationContext, layers: ReadonlyArray<Layer>, jobs: ReadonlyArray<Job>): Promise<ContextMatch | undefined> {
  for (const layer of layers.toReversed()) {
    if (layer.kind !== 'generated') {
      continue
    }
    for (const revision of getRevisions(layer)) {
      const candidate = getContext(revision.evidence, layer.rect)
      if (await isSameContext(context, candidate)) {
        return {
          layerId: layer.id,
          context: candidate,
        }
      }
    }
  }
  for (const job of jobs.toReversed()) {
    if (job.target !== 'canvas' || !job.inputs) {
      continue
    }
    const candidate = getContext(job.inputs, job.rect)
    if (await isSameContext(context, candidate)) {
      return {
        layerId: job.layerId,
        context: candidate,
      }
    }
  }
  return undefined
}
