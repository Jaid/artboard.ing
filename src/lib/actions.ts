import type {Asset} from './assets.ts'
import type {Point, Rect} from './geometry.ts'
import type {RatioString} from './ratio.ts'
import type {Ingredient, IngredientOrigin, Layer, ProjectDocument} from './state.ts'
import type {CommitOptions} from './store/index.ts'

import {createId} from '#src/lib/createId.ts'

import {normalizeAdjustments} from './adjustments/index.ts'
import {assets} from './assets.ts'
import {getContentBounds, isBackgroundLayer} from './composite.ts'
import {getGenerationRegion} from './generationRegion.ts'
import {containSize, coverRect, rectCenter, rectFromCenter, sizeFromArea} from './geometry.ts'
import {createThumbnailDataUrl, looksLikeImage, normalizeImage} from './image.ts'
import {getModel} from './models/index.ts'
import {getModelSettings, saveModelSettings} from './models/settings.ts'
import {getErrorMessage, notify} from './notices.ts'
import {closestRatio, parseRatio} from './ratio.ts'
import {normalizeShots} from './shots.ts'
import {createEmptyDocument, createFrame, createInitialEditorState, defaultImportedMask, editorStore, projectStore} from './state.ts'
import {fitViewToRect} from './viewport.ts'

const stripExtension = (name: string) => name.replace(/\.[^.]+$/, '') || name
let workspaceEpoch = 0
/** changes whenever the workspace is replaced, so pending work can tell that its results no longer belong */
export const getWorkspaceEpoch = () => workspaceEpoch
export const advanceWorkspaceEpoch = () => {
  workspaceEpoch++
}

export const getLayer = (id: string | null) => (id ? projectStore.state.layers.find(layer => layer.id === id) : undefined)

/** Only imported layers above the base can be moved, resized and rotated. Generated layers are pinned to the frame they were generated in, and the base layer anchors the canvas. */
export const isLayerTransformable = (layer: Layer, layers: ReadonlyArray<Layer> = projectStore.state.layers) => layer.kind === 'import' && !isBackgroundLayer(layers, layer)

export const setFrame = (frame: Rect) => {
  editorStore.set({frame})
}

/** Changes the frame ratio while keeping its center and area. */
export const setRatio = (ratio: RatioString) => {
  editorStore.set(state => {
    const {frame} = state
    const size = sizeFromArea(frame.width * frame.height, parseRatio(ratio))
    return {
      ...state,
      ratio,
      frame: rectFromCenter(rectCenter(frame), size),
    }
  })
}

/** Covers the target with the smallest frame of the closest supported ratio. */
export const fitFrameToRect = (target: Rect) => {
  const model = getModel(editorStore.state.modelId)
  const ratio = closestRatio(target.width / target.height, model.aspectRatios)
  editorStore.set({
    ratio,
    frame: coverRect(target, parseRatio(ratio)),
  })
}

export const fitFrameToContent = () => {
  const bounds = getContentBounds(projectStore.state.layers)
  if (!bounds) {
    notify('info', 'There is no visible content to frame yet.')
    return
  }
  fitFrameToRect(bounds)
}

/** Shows the region the next generation uses: the frame, or all artwork while the frame is off. */
export const fitViewToFrame = () => {
  fitViewToRect(getGenerationRegion(editorStore.state, projectStore.state.layers).frame)
}

export const setFrameEnabled = (frameEnabled: boolean) => {
  editorStore.set({frameEnabled})
}

export const fitViewToContent = () => {
  const bounds = getContentBounds(projectStore.state.layers)
  fitViewToRect(bounds ?? editorStore.state.frame)
}

export const setModel = (modelId: string) => {
  const model = getModel(modelId)
  editorStore.set({
    modelId: model.id,
    ...getModelSettings(model),
  })
  const {ratio} = editorStore.state
  if (!model.supportsRatio(ratio)) {
    setRatio(closestRatio(parseRatio(ratio), model.aspectRatios))
  }
}

export const setResolution = (resolution: string) => {
  saveModelSettings(editorStore.state.modelId, {resolution})
  editorStore.set({resolution})
}

export const setQuality = (quality: string) => {
  saveModelSettings(editorStore.state.modelId, {quality})
  editorStore.set({quality})
}

export const setBackground = (background: string) => {
  saveModelSettings(editorStore.state.modelId, {background})
  editorStore.set({background})
}

export const setShots = (shots: number) => {
  editorStore.set({shots: normalizeShots(shots)})
}

export const setPrompt = (prompt: string) => {
  editorStore.set({prompt})
}

export const selectLayer = (id: string | null) => {
  if (editorStore.state.selectedLayerId !== id) {
    editorStore.set({
      selectedLayerId: id,
      ...editorStore.state.tool === 'mask' && (id === null || projectStore.state.layers[0]?.id === id) ? {tool: 'frame' as const} : {},
    })
  }
}

const mapLayers = (document: ProjectDocument, id: string, mapper: (layer: Layer) => Layer): ProjectDocument => ({
  ...document,
  layers: document.layers.map(layer => (layer.id === id ? mapper(layer) : layer)),
})

type LayerPatch = Partial<Pick<Layer, 'adjustments' | 'area' | 'contentAware' | 'feather' | 'featherAllEdges' | 'name' | 'offsetX' | 'offsetY' | 'opacity' | 'rect' | 'rotation' | 'roundness' | 'visible'>>

export const updateLayer = (id: string, patch: LayerPatch, options: CommitOptions = {}) => {
  const layer = getLayer(id)
  if (!layer) {
    return
  }
  if ((patch.rect || patch.rotation !== undefined) && !isLayerTransformable(layer)) {
    return
  }
  if (patch.rect && (!Object.values(patch.rect).every(Number.isFinite) || patch.rect.width <= 0 || patch.rect.height <= 0)) {
    return
  }
  for (const key of ['area', 'feather', 'opacity', 'roundness'] as const) {
    if (patch[key] === undefined) {
      continue
    }
    if (!Number.isFinite(patch[key])) {
      return
    }
    patch[key] = Math.min(1, Math.max(0, patch[key]))
  }
  for (const key of ['offsetX', 'offsetY'] as const) {
    if (patch[key] === undefined) {
      continue
    }
    if (!Number.isFinite(patch[key])) {
      return
    }
    patch[key] = Math.min(1, Math.max(-1, patch[key]))
  }
  if (patch.rotation !== undefined) {
    if (!Number.isFinite(patch.rotation)) {
      return
    }
    patch.rotation = ((patch.rotation + 180) % 360 + 360) % 360 - 180
  }
  if ('adjustments' in patch) {
    patch.adjustments &&= normalizeAdjustments(patch.adjustments)
  }
  projectStore.commit(document => mapLayers(document, id, current => {
    const next = {
      ...current,
      ...patch,
    }
    if (!next.adjustments) {
      delete next.adjustments
    }
    if (next.opacity === undefined || next.opacity >= 1) {
      delete next.opacity
    }
    return next
  }), options)
}

export const removeLayer = (id: string) => {
  projectStore.commit(document => ({
    ...document,
    layers: document.layers.filter(layer => layer.id !== id),
  }))
  if (editorStore.state.selectedLayerId === id) {
    selectLayer(null)
  }
}

export const moveLayerInStack = (id: string, direction: -1 | 1) => {
  projectStore.commit(document => {
    const index = document.layers.findIndex(layer => layer.id === id)
    const target = index + direction
    if (index === -1 || target < 0 || target >= document.layers.length) {
      return document
    }
    const layers = [...document.layers]
    const [layer] = layers.splice(index, 1)
    layers.splice(target, 0, layer)
    return {
      ...document,
      layers,
    }
  })
}

/** Adds a layer, and its collection entry when the layer’s image is not in the collection yet, as one undo step. */
export const addLayer = (layer: Layer, ingredient?: Ingredient) => {
  projectStore.commit(document => withIngredient({
    ...document,
    layers: [...document.layers, layer],
  }, ingredient))
}

const importOffset = 32

/**
 * Where a new canvas image goes.
 * The very first image defines the world scale: it is placed at its natural size.
 * Later images are centered on the given point (or the frame) and scaled down to fit into the frame if they are larger.
 */
export const getPlacementRect = (size: {
  height: number
  width: number
}, worldPoint?: Point, offset = 0): Rect => {
  if (projectStore.state.layers.length === 0) {
    return worldPoint ? rectFromCenter(worldPoint, size) : {
      x: 0,
      y: 0,
      width: size.width,
      height: size.height,
    }
  }
  const {frame} = editorStore.state
  const fits = size.width <= frame.width && size.height <= frame.height
  const fitted = fits ? size : containSize(frame, size.width / size.height)
  const center = worldPoint ?? rectCenter(frame)
  return rectFromCenter({
    x: center.x + offset,
    y: center.y + offset,
  }, fitted)
}

/** Stores an imported image with its collection entry, which is not committed yet. Nothing is returned once the workspace was replaced meanwhile. */
const prepareImport = async (file: File, epoch: number) => {
  const {blob, decoded} = await normalizeImage(file)
  if (epoch !== workspaceEpoch) {
    decoded.bitmap.close()
    return
  }
  const asset = await assets.add(blob, decoded)
  const ingredient = await createIngredient(asset, stripExtension(file.name || 'Pasted image'), 'import')
  if (epoch !== workspaceEpoch) {
    return
  }
  return {
    asset,
    ingredient,
  }
}

/** Adds dropped or pasted images as canvas layers. Each one also becomes a numbered collection item. */
export const importLayers = async (files: ReadonlyArray<File>, worldPoint?: Point) => {
  const epoch = workspaceEpoch
  const images = files.filter(looksLikeImage)
  if (images.length < files.length) {
    notify('error', `Skipped ${files.length - images.length} file${files.length - images.length === 1 ? '' : 's'} that are not images.`)
  }
  let offset = 0
  for (const file of images) {
    try {
      const prepared = await prepareImport(file, epoch)
      if (!prepared) {
        return
      }
      const {asset, ingredient} = prepared
      const isFirst = projectStore.state.layers.length === 0
      const rect = getPlacementRect(asset, isFirst ? undefined : worldPoint, isFirst ? 0 : offset)
      if (!isFirst) {
        offset += importOffset
      }
      const layer: Layer = {
        ...defaultImportedMask,
        id: createId(),
        kind: 'import',
        name: ingredient.name,
        assetId: asset.id,
        rect,
        visible: true,
        createdAt: Date.now(),
      }
      addLayer(layer, ingredient)
      if (isFirst) {
        fitFrameToRect(rect)
        fitViewToRect(editorStore.state.frame)
      }
    } catch (error) {
      notify('error', `Could not import ${file.name || 'image'}: ${getErrorMessage(error)}`)
    }
  }
}

/** numbers handed out to entries that are still being prepared, so concurrent imports never share one */
let ingredientSequence = 1
const getNextIngredientIndex = () => {
  ingredientSequence = Math.max(ingredientSequence, projectStore.state.nextIngredientIndex)
  return ingredientSequence++
}

/** Builds a numbered collection entry. The number is reserved immediately, so it is never handed out twice. */
export async function createIngredient(asset: Asset, name: string, origin: IngredientOrigin): Promise<Ingredient> {
  const index = getNextIngredientIndex()
  return {
    id: createId(),
    index,
    assetId: asset.id,
    name,
    ...typeof origin === 'string' ? {kind: origin} : {
      kind: 'generated',
      evidence: origin,
    },
    thumbnail: await createThumbnailDataUrl(asset.bitmap),
    createdAt: Date.now(),
  }
}

export function withIngredient(document: ProjectDocument, ingredient?: Ingredient): ProjectDocument {
  if (!ingredient || document.ingredients.some(item => item.assetId === ingredient.assetId || item.index === ingredient.index)) {
    return document
  }
  return {
    ...document,
    nextIngredientIndex: Math.max(document.nextIngredientIndex, ingredient.index + 1),
    ingredients: [...document.ingredients, ingredient],
  }
}

export const addIngredients = async (files: ReadonlyArray<File>) => {
  const epoch = workspaceEpoch
  const images = files.filter(looksLikeImage)
  if (images.length < files.length) {
    notify('error', 'Only images can be used as prompt ingredients.')
  }
  const added: Array<Ingredient> = []
  for (const file of images) {
    try {
      const prepared = await prepareImport(file, epoch)
      if (!prepared) {
        return []
      }
      projectStore.commit(document => withIngredient(document, prepared.ingredient))
      added.push(prepared.ingredient)
    } catch (error) {
      notify('error', `Could not add ${file.name || 'image'}: ${getErrorMessage(error)}`)
    }
  }
  return added
}

/** Removes an image from the collection. Its number is never reused, and layers showing it keep their pixels. */
export const removeIngredient = (id: string) => {
  projectStore.commit(document => ({
    ...document,
    ingredients: document.ingredients.filter(ingredient => ingredient.id !== id),
  }))
}

export const undo = () => projectStore.undo()

export const redo = () => projectStore.redo()

export const resetProject = () => {
  advanceWorkspaceEpoch()
  ingredientSequence = 1
  for (const job of editorStore.state.jobs) {
    job.controller.abort()
  }
  projectStore.reset(createEmptyDocument())
  const initial = createInitialEditorState()
  editorStore.set(state => ({
    ...initial,
    prompt: '',
    demoMode: state.demoMode,
    modelId: state.modelId,
    resolution: state.resolution,
    quality: state.quality,
    background: state.background,
    shots: state.shots,
    ratio: state.ratio,
    frameEnabled: state.frameEnabled,
    frame: createFrame(state.ratio, {
      x: 512,
      y: 512,
    }),
    sessionCost: state.sessionCost,
  }))
  fitViewToFrame()
}
