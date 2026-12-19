import type {GenerationRevision, Ingredient, Layer} from './state.ts'

import {getLayer} from './actions.ts'
import {setContentAwareAlignment, supportsContentAwareAlignment} from './contentAware.ts'
import {projectStore} from './state.ts'

export const getRevisionIndex = (layer: Layer) => layer.revision ?? 0

/** every shot of a generated layer in creation order, with the shown one up to date; empty for imports */
export const getRevisions = (layer: Layer): ReadonlyArray<GenerationRevision> => {
  if (layer.kind !== 'generated') {
    return []
  }
  const shown = {
    assetId: layer.assetId,
    evidence: layer.evidence,
    ...layer.alignment ? {alignment: layer.alignment} : {},
  }
  return layer.revisions?.with(getRevisionIndex(layer), shown) ?? [shown]
}

const selectRevision = (layer: Layer, revisions: ReadonlyArray<GenerationRevision>, index: number): Layer => {
  if (layer.kind !== 'generated' || revisions.length < 2 || !revisions[index]) {
    return layer
  }
  const next: Layer = {
    ...layer,
    ...revisions[index],
    revisions,
    revision: index,
  }
  if (!revisions[index].alignment) {
    delete next.alignment
  }
  return next
}

export const withRevision = (layer: Layer, index: number) => selectRevision(layer, getRevisions(layer), index)

export const withAddedRevision = (layer: Layer, revision: GenerationRevision): Layer => {
  const revisions = [...getRevisions(layer), revision]
  return selectRevision(layer, revisions, revisions.length - 1)
}

export const findRevisionIngredient = (revision: GenerationRevision, ingredients: ReadonlyArray<Ingredient>) => ingredients.find(item => item.assetId === revision.assetId) ?? ingredients.find(item => item.evidence?.id === revision.evidence.id)

/** the collection numbers of a layer’s revisions in revision order; revisions whose collection item was deleted are left out */
export const getRevisionIndices = (layer: Layer, ingredients: ReadonlyArray<Ingredient>) => {
  const indices = getRevisions(layer).flatMap(revision => findRevisionIngredient(revision, ingredients)?.index ?? [])
  return [...new Set(indices)]
}

type AssetOccurrence = {
  buried: boolean
  layer: Layer
}

export const getAssetOccurrences = (layers: ReadonlyArray<Layer>, assetId: string) => layers.flatMap((layer): Array<AssetOccurrence> => {
  if (layer.assetId === assetId) {
    return [{
      layer,
      buried: false,
    }]
  }
  return layer.revisions?.some(revision => revision.assetId === assetId) ? [{
    layer,
    buried: true,
  }] : []
})

/** Shows another revision of a generated layer as one undo step. */
const showRevision = (id: string, index: number) => {
  const layer = getLayer(id)
  if (!layer || index === getRevisionIndex(layer) || !layer.revisions?.[index]) {
    return
  }
  projectStore.commit(document => ({
    ...document,
    layers: document.layers.map(item => (item.id === id ? withRevision(item, index) : item)),
  }))
  const shown = getLayer(id)
  // Content-aware alignment stays on across revisions; a revision that was never analyzed is registered now.
  if (shown?.contentAware && !shown.alignment && supportsContentAwareAlignment(shown)) {
    setContentAwareAlignment(id, true)
  }
}

/** Steps through the revisions of a generated layer, without wrapping around. */
export const stepRevision = (id: string, direction: -1 | 1) => {
  const layer = getLayer(id)
  if (layer) {
    showRevision(id, getRevisionIndex(layer) + direction)
  }
}
