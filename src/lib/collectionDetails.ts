import type {Ingredient, Layer} from './state.ts'

import {getAssetOccurrences} from './revisions.ts'

export const kindTitles: Record<Ingredient['kind'], string> = {
  import: 'import',
  generated: 'generation',
  snapshot: 'canvas snapshot',
}

const layerCount = (count: number) => `${count} layer${count === 1 ? '' : 's'}`

/** where the image of a collection entry is used, like “Shown by 2 layers · Unselected revision in 1 layer” */
export const describeUsage = (layers: ReadonlyArray<Layer>, assetId: string) => {
  const occurrences = getAssetOccurrences(layers, assetId)
  const buried = occurrences.filter(item => item.buried).length
  const shown = occurrences.length - buried
  return [shown && `Shown by ${layerCount(shown)}`, buried && `Unselected revision in ${layerCount(buried)}`].filter(Boolean).join(' · ') || 'Not on the canvas'
}
