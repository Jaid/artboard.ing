import type {Rect} from '#src/lib/geometry.ts'
import type {GenerationEvidence, Ingredient, Layer, ProjectDocument} from '#src/lib/state.ts'

import {assets} from '#src/lib/assets.ts'
import {projectStore} from '#src/lib/state.ts'

export const createRect = (width: number, height: number, x = 0, y = 0): Rect => ({
  x,
  y,
  width,
  height,
})

export const createEvidence = (id: string, extra: Partial<GenerationEvidence> = {}): GenerationEvidence => ({
  id,
  capturedAt: 0,
  compiledPrompt: 'a cat',
  frame: createRect(100, 100),
  modelId: 'google/gemini-nano-banana-3',
  outputAssetId: `out-${id}`,
  prompt: 'a cat',
  quality: '',
  ratio: '1:1',
  referenceAssetIds: [],
  resolution: '',
  ...extra,
})

export const createLayer = (id: string, {kind, evidence, ...extra}: Partial<Layer> = {}): Layer => ({
  id,
  assetId: `asset-${id}`,
  name: id,
  ...kind === 'generated' ? {
    kind,
    evidence: evidence ?? createEvidence(id),
  } : {kind: 'import'},
  createdAt: 0,
  visible: true,
  area: 1,
  feather: 0,
  rect: createRect(100, 100),
  ...extra,
})

export const createIngredient = (index: number, {kind, evidence, ...extra}: Partial<Ingredient> = {}): Ingredient => ({
  id: `ingredient-${index}`,
  assetId: `asset-${index}`,
  index,
  name: `Image ${index}`,
  ...kind === 'generated' ? {
    kind,
    evidence: evidence ?? createEvidence(String(index), {outputAssetId: extra.assetId ?? `asset-${index}`}),
  } : {kind: kind ?? 'import'},
  thumbnail: 'data:image/webp;base64,AAAA',
  createdAt: 0,
  ...extra,
})

/** a document whose collection counter continues after its highest number, unless given */
export const createDocument = ({layers = [], ingredients = [], nextIngredientIndex}: Partial<ProjectDocument> = {}): ProjectDocument => ({
  layers,
  ingredients,
  nextIngredientIndex: nextIngredientIndex ?? Math.max(0, ...ingredients.map(ingredient => ingredient.index)) + 1,
})

export const resetProject = (document: Partial<ProjectDocument> = {}) => {
  projectStore.reset(createDocument(document))
}

/** Registers an image without pixels for components that only need it to be loaded. The registry is shared, so every test needs its own ID. */
export const loadAsset = (id: string, width = 64, height = 48) => assets.add(new Blob([], {type: 'image/png'}), {
  bitmap: {close() {}} as ImageBitmap,
  width,
  height,
}, id)
