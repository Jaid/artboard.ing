import {getRevisionIndices} from './revisions.ts'
import {projectStore} from './state.ts'
import {Store} from './store/index.ts'

type CollectionStep = 'first' | 'last' | 'next' | 'previous'

export const collectionDialogStore = new Store<{
  /** collection number of the tile whose details are shown; 0 is the live frame view, null means closed */
  index: number | null
  /** the generated layer whose revisions the steps are restricted to; null goes through the whole collection */
  layerId: string | null
}>({
  index: null,
  layerId: null,
})
/** Shows the details of a tile. With a layer, the steps only go through the collection items of its revisions. */
export const openCollectionDialog = (index: number, layerId: string | null = null) => collectionDialogStore.set({
  index,
  layerId,
})
export const closeCollectionDialog = () => {
  if (collectionDialogStore.state.index !== null) {
    collectionDialogStore.set({
      index: null,
      layerId: null,
    })
  }
}
/** Finds the collection number a step leads to, in the order of the tiles. Next and previous wrap around. */
export const stepCollectionIndex = (order: ReadonlyArray<number>, current: number, step: CollectionStep) => {
  if (step === 'first') {
    return order[0]
  }
  if (step === 'last') {
    return order.at(-1)
  }
  const position = order.indexOf(current)
  if (position === -1) {
    return order[0]
  }
  return order[(position + (step === 'next' ? 1 : -1) + order.length) % order.length]
}
const getCollectionDialogOrder = () => {
  const {layers, ingredients} = projectStore.state
  const {layerId} = collectionDialogStore.state
  const layer = layerId === null ? undefined : layers.find(item => item.id === layerId)
  // Once the layer is gone, the dialog goes through the whole collection again.
  if (layer) {
    return getRevisionIndices(layer, ingredients)
  }
  return [0, ...ingredients.map(item => item.index)]
}
export const stepCollectionDialog = (step: CollectionStep) => {
  const current = collectionDialogStore.state.index
  if (current === null) {
    return
  }
  const index = stepCollectionIndex(getCollectionDialogOrder(), current, step)
  if (index !== undefined && index !== current) {
    collectionDialogStore.set({index})
  }
}
