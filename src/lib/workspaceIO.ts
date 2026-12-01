import type {Point} from './geometry.ts'
import type {Ingredient} from './state.ts'

import {addLayer, createIngredient, fitFrameToRect, getPlacementRect, getWorkspaceEpoch, resetProject, withIngredient} from './actions.ts'
import {assets} from './assets.ts'
import {flushAutosave, resumeAutosave} from './autosave.ts'
import {renderRegion} from './composite.ts'
import {createId} from './createId.ts'
import {getExportPlan} from './exporting.ts'
import {encodeCanvas} from './image.ts'
import {defaultImportedMask, editorStore, projectStore} from './state.ts'

export {openPortableProject, savePortableProject} from './portableProject.ts'

export async function newProject() {
  resetProject()
  resumeAutosave()
  await flushAutosave()
}
export async function referenceAsset(assetId: string, name: string, kind: Ingredient['kind'], evidence?: Ingredient['evidence']) {
  const epoch = getWorkspaceEpoch()
  const existing = projectStore.state.ingredients.find(item => item.assetId === assetId)
  if (existing) {
    return existing
  }
  const ingredient = await createIngredient(assets.require(assetId), name, kind, evidence)
  if (epoch !== getWorkspaceEpoch()) {
    throw new Error('The workspace changed while the reference was being prepared.')
  }
  projectStore.commit(document => withIngredient(document, ingredient))
  return projectStore.state.ingredients.find(item => item.assetId === assetId) ?? ingredient
}
export async function captureCanvasSnapshot() {
  const epoch = getWorkspaceEpoch()
  const layers = projectStore.state.layers
  if (!layers.some(layer => layer.visible)) {
    throw new Error('Add artwork before capturing a snapshot.')
  }
  const region = {...editorStore.state.frame}
  const size = getExportPlan(layers, region)
  if (size.limited) {
    throw new Error('This snapshot exceeds the pixel limit. Use a smaller frame.')
  }
  const {canvas} = renderRegion({
    layers,
    region,
    size,
    measureEmpty: false,
  })
  const asset = await assets.add(await encodeCanvas(canvas))
  if (epoch !== getWorkspaceEpoch()) {
    throw new Error('The workspace changed while the snapshot was being prepared.')
  }
  const now = new Date
  return referenceAsset(asset.id, `Snapshot ${now.toLocaleTimeString([], {
    hour: '2-digit',
    minute: '2-digit',
  })}`, 'snapshot')
}
/** Places a movable copy of a collection image onto the canvas, centered on the given world point or the frame. */
export function placeIngredient(ingredient: Ingredient, worldPoint?: Point) {
  const asset = assets.require(ingredient.assetId)
  const isFirst = !projectStore.state.layers.length
  const rect = getPlacementRect(asset, worldPoint)
  addLayer({
    id: createId(),
    assetId: asset.id,
    kind: 'import',
    name: ingredient.name,
    createdAt: Date.now(),
    visible: true,
    ...defaultImportedMask,
    rotation: 0,
    rect,
  })
  if (isFirst) {
    fitFrameToRect(rect)
  }
}
