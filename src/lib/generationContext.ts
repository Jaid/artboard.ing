import type {Rect} from './geometry.ts'
import type {GenerationInputs, Job, Layer} from './state.ts'

import {assets} from './assets.ts'
import {getRevisions} from './revisions.ts'

/**
 * Everything a canvas generation depends on besides the model and its settings: the prompt as the model receives it, the input images – the canvas inside the frame included – and the frame its result lands in.
 * Generations with the very same context are takes on the same request, so they share a layer.
 */
export type GenerationContext = GenerationInputs & {rect: Rect}

type ContextMatch = {
  context: GenerationContext
  layerId: string
}

/** A comparison can be discarded as soon as either immutable blob is collected. */
const comparisons = new WeakMap<Blob, WeakMap<Blob, Promise<boolean>>>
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
/** New captures of an unchanged canvas have different asset IDs but identical bytes. */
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
  const [left, right] = first.id < second.id ? [first.blob, second.blob] : [second.blob, first.blob]
  const matches = comparisons.getOrInsertComputed(left, () => new WeakMap)
  // An unreadable image never matches, so the generation gets its own layer.
  return matches.getOrInsertComputed(right, () => sameBytes(left, right).catch(() => false))
}

const isSameRect = (a: Rect, b: Rect) => a.x === b.x && a.y === b.y && a.width === b.width && a.height === b.height

/** Compare bytes only after the cheap checks pass. */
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
