import type {Rect} from './geometry.ts'
import type {Ingredient, Layer} from './state.ts'

import {assets} from './assets.ts'
import {getContentBounds, renderRegion} from './composite.ts'
import {getGenerationRegion} from './generationRegion.ts'
import {rectIntersection} from './geometry.ts'
import {drawScaled, MAX_EDGE, MAX_PIXELS} from './image.ts'
import {getContentRect, getLayerBounds} from './layerGeometry.ts'
import {getErrorMessage, notify} from './notices.ts'
import {editorStore, projectStore} from './state.ts'
import {Store} from './store/index.ts'

export type ExportScope = 'content' | 'frame'
export type ExportPolicy = {
  allowDownsample?: boolean
  mode?: 'canvas' | 'custom' | 'detail'
  scale?: number
}
/** what an export renders: the canvas within a region, or a collection image at its own pixels */
export type ExportSource = {
  /** defaults to the export settings of the editor */
  policy?: ExportPolicy
  scope: ExportScope
} | {
  ingredient: Ingredient
}
export type ExportFormat = {
  extension: string
  id: string
  lossless?: boolean
  mediaType: string
  /** formats without transparency get a white background instead of a black one */
  opaque?: boolean
  quality?: number
  title: string
}

const png: ExportFormat = {
  id: 'png',
  mediaType: 'image/png',
  extension: 'png',
  title: 'PNG',
  lossless: true,
}
/** Everything a browser might encode. Encoders a browser lacks silently fall back to PNG, so only the supported ones are offered. */
const exportFormatCandidates: ReadonlyArray<ExportFormat> = [
  png,
  {
    id: 'jpeg',
    mediaType: 'image/jpeg',
    extension: 'jpg',
    title: 'JPEG',
    quality: 0.96,
    opaque: true,
  },
  {
    id: 'webp',
    mediaType: 'image/webp',
    extension: 'webp',
    title: 'WebP',
    quality: 0.96,
  },
  // Chromium encodes WebP at quality 1 losslessly.
  {
    id: 'webp-lossless',
    mediaType: 'image/webp',
    extension: 'webp',
    title: 'lossless WebP',
    quality: 1,
    lossless: true,
  },
  {
    id: 'avif',
    mediaType: 'image/avif',
    extension: 'avif',
    title: 'AVIF',
    quality: 0.96,
  },
  {
    id: 'jxl',
    mediaType: 'image/jxl',
    extension: 'jxl',
    title: 'JPEG XL',
    quality: 0.96,
  },
]
let probe: HTMLCanvasElement | undefined
const canEncode = (mediaType: string) => {
  probe ??= Object.assign(document.createElement('canvas'), {
    width: 1,
    height: 1,
  })
  return probe.toDataURL(mediaType).startsWith(`data:${mediaType};`)
}
let exportFormats: ReadonlyArray<ExportFormat> | undefined
/** the formats this browser can encode, PNG first; every browser supports PNG */
export const getExportFormats = () => exportFormats ??= exportFormatCandidates.filter(format => format === png || canEncode(format.mediaType))
export const describeExportFormat = (format: ExportFormat) => [format.lossless ? 'lossless' : `quality ${Math.round((format.quality ?? 1) * 100)}%`, format.opaque ? 'white instead of transparent background' : 'keeps transparency'].join(' · ')

/** No coverage threshold: a tiny, high-resolution repair is still real image detail. */
export function getExportPlan(layers: ReadonlyArray<Layer>, region: Rect, policy: ExportPolicy = {}) {
  const mode = policy.mode ?? 'detail'
  let density = mode === 'custom' ? policy.scale ?? 1 : 1
  if (mode === 'detail') {
    for (const [index, layer] of layers.entries()) {
      if (!layer.visible || index > 0 && layer.area <= 0 || !rectIntersection(getLayerBounds(layer, index > 0), region)) {
        continue
      }
      const asset = assets.get(layer.assetId)
      if (!asset) {
        continue
      }
      const content = getContentRect(layer)
      density = Math.max(density, asset.width / content.width, asset.height / content.height)
    }
  }
  if (!Number.isFinite(density) || density <= 0) {
    throw new Error('Export scale must be a positive number.')
  }
  const requestedWidth = Math.max(1, Math.round(region.width * density))
  const requestedHeight = Math.max(1, Math.round(region.height * density))
  const reduction = Math.min(1, MAX_EDGE / Math.max(requestedWidth, requestedHeight), Math.sqrt(MAX_PIXELS / (requestedWidth * requestedHeight)))
  return {
    width: Math.max(1, Math.floor(requestedWidth * reduction)),
    height: Math.max(1, Math.floor(requestedHeight * reduction)),
    requestedWidth,
    requestedHeight,
    density: density * reduction,
    limited: reduction < 1,
  }
}
/** “frame” is the region `![0]` shows: the frame, or all artwork while the frame is off */
export const getExportRegion = (scope: ExportScope) => (scope === 'frame' ? getGenerationRegion(editorStore.state, projectStore.state.layers).frame : getContentBounds(projectStore.state.layers))
export const currentExportPolicy = (): ExportPolicy => ({
  mode: editorStore.state.exportMode,
  scale: editorStore.state.exportScale,
})

function drawCanvasExport(scope: ExportScope, format: ExportFormat, policy: ExportPolicy = currentExportPolicy()) {
  const region = getExportRegion(scope)
  if (!region) {
    throw new Error('There is nothing to export yet.')
  }
  const layers = projectStore.state.layers
  const plan = getExportPlan(layers, region, policy)
  if (plan.limited && !policy.allowDownsample) {
    throw new Error(`Preserving all detail requires ${plan.requestedWidth} × ${plan.requestedHeight} pixels. Choose a smaller frame/custom scale, or explicitly allow the reduced export in Export settings. The editable project always keeps original pixels.`)
  }
  return renderRegion({
    layers,
    region,
    size: plan,
    background: format.opaque ? '#ffffff' : undefined,
    measureEmpty: false,
  }).canvas
}
export const requireIngredientAsset = (ingredient: Ingredient) => {
  const asset = assets.get(ingredient.assetId)
  if (!asset) {
    throw new Error(`The image of ![${ingredient.index}] is not loaded.`)
  }
  return asset
}
export async function renderExport(source: ExportSource, format: ExportFormat) {
  let canvas: OffscreenCanvas
  if ('ingredient' in source) {
    const asset = requireIngredientAsset(source.ingredient)
    canvas = drawScaled(asset.bitmap, asset, format.opaque ? '#ffffff' : undefined)
  } else {
    canvas = drawCanvasExport(source.scope, format, source.policy)
  }
  const blob = await canvas.convertToBlob({
    type: format.mediaType,
    quality: format.quality,
  })
  if (blob.type !== format.mediaType) {
    throw new Error(`This browser cannot encode ${format.title}.`)
  }
  return blob
}
export const createFileName = (extension: string, date = new Date) => `artboarding_${date.toISOString().slice(0, 19).replaceAll(':', '-').replace('T', '_')}.${extension}`
export function downloadBlob(blob: Blob, fileName: string) {
  const url = URL.createObjectURL(blob)
  const anchor = document.createElement('a')
  anchor.href = url
  anchor.download = fileName
  anchor.click()
  setTimeout(() => URL.revokeObjectURL(url), 10_000)
}
const mediaTypeExtensions: Record<string, string> = {
  'image/jpeg': 'jpg',
  'image/svg+xml': 'svg',
  'image/x-icon': 'ico',
}
export const getExtension = (mediaType: string) => mediaTypeExtensions[mediaType] ?? (/^image\/([\da-z]+)$/.exec(mediaType)?.[1] ?? 'png')
/** a file name without characters that common file systems reject, or undefined if nothing usable remains */
export const sanitizeFileName = (name: string) => {
  const cleaned = name.replaceAll(/[\u{0}-\u{1F}"*/:<>?\\|]+/gu, ' ').replaceAll(/\s+/g, ' ').trim().replace(/^\.+/, '').slice(0, 100).trim()
  return cleaned || undefined
}
const getIngredientBaseName = (ingredient: Pick<Ingredient, 'index' | 'name'>) => sanitizeFileName(ingredient.name) ?? `artboarding_${ingredient.index}`
export const getIngredientFileName = (ingredient: Pick<Ingredient, 'index' | 'name'>, mediaType: string) => `${getIngredientBaseName(ingredient)}.${getExtension(mediaType)}`
export function exportIngredient(ingredient: Ingredient) {
  try {
    const asset = requireIngredientAsset(ingredient)
    downloadBlob(asset.blob, getIngredientFileName(ingredient, asset.blob.type))
    notify('success', `![${ingredient.index}] exported.`)
  } catch (error) {
    notify('error', getErrorMessage(error))
  }
}
export async function exportImage(source: ExportSource, format: ExportFormat) {
  try {
    const blob = await renderExport(source, format)
    if ('ingredient' in source) {
      downloadBlob(blob, `${getIngredientBaseName(source.ingredient)}.${format.extension}`)
      notify('success', `![${source.ingredient.index}] exported as ${format.title}.`)
    } else {
      downloadBlob(blob, createFileName(format.extension))
      notify('success', `${format.title} exported.`)
    }
  } catch (error) {
    notify('error', getErrorMessage(error))
  }
}
/** Browsers only take PNG as clipboard image. */
export async function copyImage(source: ExportSource) {
  try {
    if (!isSecureContext) {
      throw new Error('Clipboard images require HTTPS or localhost. Use PNG download on this origin.')
    }
    await navigator.clipboard.write([new ClipboardItem({'image/png': renderExport(source, png)})])
    notify('success', 'PNG copied to clipboard.')
  } catch (error) {
    notify('error', `Could not copy: ${getErrorMessage(error)}`)
  }
}

export const exportDialogStore = new Store<{
  /** explicit permission to export below full detail when the plan exceeds the pixel limits */
  allowDownsample: boolean
  /** collection number of what is exported; 0 is the canvas */
  index: number
  open: boolean
  /** the canvas region, only used for collection number 0 */
  scope: ExportScope
}>({
  allowDownsample: false,
  index: 0,
  open: false,
  scope: 'frame',
})
/** opens the export of a collection tile, where 0 is the canvas, preset to the frame region */
export const openExportDialog = (index = 0) => exportDialogStore.set({
  allowDownsample: false,
  index,
  open: true,
  scope: 'frame',
})
export const closeExportDialog = () => exportDialogStore.set({open: false})
