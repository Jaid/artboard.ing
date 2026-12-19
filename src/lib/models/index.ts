import type {RatioString} from '../ratio.ts'
import type {InputImageLimits} from './inputLimits.ts'
import type {ModelIcon, ModelTraits} from './modelTraits.ts'

import queryParameters, {customModelIds} from '#src/queryParameters.ts'

import {isRecord} from '../isRecord.ts'
import {isRatioString} from '../ratio.ts'
import {Store} from '../store/index.ts'
import {ImageModel} from './base/ImageModel.ts'
import snapshot from './catalog.json'
import {defaultInputLimits, mergeInputLimits} from './inputLimits.ts'
import {findModelTraits} from './modelTraits.ts'

type Capability = {
  max: number
  /** for input_references: the most pixels a single image may have */
  max_pixels?: number
  min: number
  /** for input_references: the fewest pixels the shorter edge of an image may have */
  min_edge?: number
  type: 'range'
} | {
  type: 'enum'
  values: Array<string>
}
type ImageCatalogEntry = {
  id: string
  supported_parameters: Partial<Record<string, Capability>>
}
const requestedModelIds = new Set(snapshot.data.map(row => row.id))
const titles: Record<string, string> = {
  'google/gemini-3.1-flash-lite-image': 'Gemini Flash Lite',
  'black-forest-labs/flux-3-1-image': 'Flux 3.1',
  'bytedance-seed/seedream-5-5': 'Seedream 5.5',
  'bytedance-seed/seedream-5-0-flash': 'Seedream Flash',
  'bytedance-seed/seedream-5-0-lite': 'Seedream Lite',
  'bytedance-seed/seedream-5-0-pro': 'Seedream Pro',
}
const isPositive = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value) && value > 0

/** Treat discovery data as untrusted. Absence in this catalog is not a claim about account access. */
export function parseImageCatalog(value: unknown): Array<ImageCatalogEntry> {
  if (!isRecord(value) || !Array.isArray(value.data)) {
    throw new Error('Invalid Image API model catalog.')
  }
  const entries: Array<ImageCatalogEntry> = []
  for (const row of value.data) {
    if (!isRecord(row) || typeof row.id !== 'string' || !requestedModelIds.has(row.id) || !isRecord(row.supported_parameters)) {
      continue
    }
    const supported_parameters: ImageCatalogEntry['supported_parameters'] = {}
    for (const key of ['aspect_ratio', 'background', 'input_references', 'quality', 'resolution']) {
      const cap = row.supported_parameters[key]
      if (!isRecord(cap)) {
        continue
      }
      if (cap.type === 'enum' && Array.isArray(cap.values) && cap.values.every(v => typeof v === 'string')) {
        supported_parameters[key] = {
          type: 'enum',
          values: cap.values,
        }
      } else if (cap.type === 'range' && typeof cap.min === 'number' && typeof cap.max === 'number' && Number.isFinite(cap.min) && Number.isFinite(cap.max) && cap.max >= cap.min) {
        supported_parameters[key] = {
          type: 'range',
          min: cap.min,
          max: cap.max,
          ...isPositive(cap.max_pixels) ? {max_pixels: cap.max_pixels} : {},
          ...isPositive(cap.min_edge) ? {min_edge: cap.min_edge} : {},
        }
      }
    }
    const ratio = supported_parameters.aspect_ratio
    if (ratio?.type !== 'enum' || !ratio.values.some(isRatioString)) {
      continue
    }
    entries.push({
      id: row.id,
      supported_parameters,
    })
  }
  if (!entries.length) {
    throw new Error('The Image API catalog contains none of the requested models.')
  }
  return entries
}

const bundled = new Map(parseImageCatalog(snapshot).map(row => [row.id, row]))
const live = new Map<string, ImageCatalogEntry>
const capabilities = (id: string) => (live.get(id) ?? bundled.get(id))?.supported_parameters
export const catalogStore = new Store({
  source: 'snapshot',
  updatedAt: snapshot.retrievedAt,
  error: '',
})
const values = (id: string, key: string) => {
  const cap = capabilities(id)?.[key]
  return cap?.type === 'enum' ? cap.values : []
}
const getTraits = (model: ImageModel): ModelTraits | undefined => findModelTraits(model.shortId)
/** ratios, controls and hooks only describe what ai_endpoint serves, so they are ignored for OpenRouter */
const getEndpointTraits = (model: ImageModel) => (queryParameters.ai_endpoint ? getTraits(model) : undefined)
class CatalogImageModel extends ImageModel {
  constructor(readonly id: string, readonly catalogTitle: string) {
    super()
  }
  get aspectRatios(): ReadonlyArray<RatioString> {
    return getEndpointTraits(this)?.ratios ?? values(this.id, 'aspect_ratio').filter(isRatioString)
  }
  /** CLIProxyAPI drops background on both chat and image requests. */
  get backgrounds(): ReadonlyArray<string> {
    return queryParameters.ai_endpoint ? [] : values(this.id, 'background')
  }
  get icon(): ModelIcon | undefined {
    return getTraits(this)?.icon
  }
  /** Where discovery declares limits for single images, they win over the documented ones from the traits. */
  override get inputLimits(): InputImageLimits {
    const cap = capabilities(this.id)?.input_references
    return mergeInputLimits(defaultInputLimits, getTraits(this)?.inputs, cap?.type === 'range' ? {
      maxPixels: cap.max_pixels,
      minEdge: cap.min_edge,
    } : undefined)
  }
  get maxReferences(): number {
    const cap = capabilities(this.id)?.input_references
    return getEndpointTraits(this)?.maxReferences ?? (cap?.type === 'range' ? Math.max(0, Math.floor(cap.max)) : 0)
  }
  get note() {
    return `${live.has(this.id) ? 'Live Image API' : 'Bundled capability snapshot'} · up to ${this.maxReferences} reference images`
  }
  get qualities(): ReadonlyArray<string> {
    return getEndpointTraits(this)?.controls?.quality ?? values(this.id, 'quality')
  }
  get resolutions(): ReadonlyArray<string> {
    return getEndpointTraits(this)?.controls?.resolution ?? values(this.id, 'resolution')
  }
  get title(): string {
    return getTraits(this)?.title ?? this.catalogTitle
  }
  get vendor(): string {
    return getTraits(this)?.vendor ?? this.id.split('/')[0]
  }
}
const catalogModels: ReadonlyArray<ImageModel> = snapshot.data.map(row => new CatalogImageModel(row.id, titles[row.id] ?? row.name))
const defaultCustomRatios: ReadonlyArray<RatioString> = ['1:1', '3:4', '4:3', '9:16', '16:9']
/** a model given by a model_id query parameter or a models ID the catalog lacks; capabilities come from a catalog model with the same ID, if there is one */
class CustomImageModel extends ImageModel {
  constructor(readonly id: string, readonly base?: ImageModel) {
    super()
  }
  get aspectRatios(): ReadonlyArray<RatioString> {
    if (queryParameters.ratios.length) {
      return queryParameters.ratios
    }
    return getEndpointTraits(this)?.ratios ?? this.base?.aspectRatios ?? defaultCustomRatios
  }
  get backgrounds(): ReadonlyArray<string> {
    return this.base?.backgrounds ?? []
  }
  get icon(): ModelIcon | undefined {
    return getTraits(this)?.icon
  }
  override get inputLimits(): InputImageLimits {
    return this.base?.inputLimits ?? mergeInputLimits(defaultInputLimits, getTraits(this)?.inputs)
  }
  get maxReferences(): number {
    return getEndpointTraits(this)?.maxReferences ?? this.base?.maxReferences ?? 16
  }
  get note() {
    return `Custom model from the URL · up to ${this.maxReferences} reference images`
  }
  get qualities(): ReadonlyArray<string> {
    return getEndpointTraits(this)?.controls?.quality ?? this.base?.qualities ?? []
  }
  get resolutions(): ReadonlyArray<string> {
    return getEndpointTraits(this)?.controls?.resolution ?? this.base?.resolutions ?? []
  }
  /** sent as is, even if it contains a slash */
  override get shortId() {
    return this.id
  }
  get title(): string {
    return getTraits(this)?.title ?? this.id
  }
  get vendor(): string {
    return getTraits(this)?.vendor ?? 'Custom'
  }
}
const matchesId = (model: ImageModel, id: string) => model.id === id || model.shortId === id
const findIn = (candidates: ReadonlyArray<ImageModel>, id: string) => candidates.find(model => matchesId(model, id))
/** IDs from the models parameter that the catalog lacks become custom models, just like model_id */
const customIds = new Set(customModelIds)
for (const id of queryParameters.models) {
  if (!findIn(catalogModels, id)) {
    customIds.add(id)
  }
}
const customModels = Array.from(customIds, id => new CustomImageModel(id, findIn(catalogModels, id)))
/**
 * Limits the available models to the listed IDs, in their order, after the model_id models.
 *
 * Without listed IDs, every model is available. Earlier models win over later ones that share an ID.
 */
export const pickListedModels = (available: ReadonlyArray<ImageModel>, listedIds: ReadonlyArray<string>, pinned: ReadonlyArray<ImageModel> = []) => {
  if (!listedIds.length) {
    return available
  }
  const picked = new Set(pinned)
  for (const id of listedIds) {
    const model = findIn(available, id)
    if (model) {
      picked.add(model)
    }
  }
  return [...picked]
}
/** custom models come first, so they win over a catalog model whose short ID they share */
const availableModels = [...customModels, ...catalogModels]
export const models = pickListedModels(availableModels, queryParameters.models, customModels.filter(model => customModelIds.includes(model.id)))
export const defaultModel = queryParameters.models.length || customModelIds.length ? models[0] : findIn(models, 'google/gemini-nano-banana-3') ?? models[0]
export const findModel = (id: unknown) => (typeof id === 'string' ? findIn(models, id.trim()) : undefined)
export const getModel = (id: unknown): ImageModel => findModel(id) ?? defaultModel
/** A request capture can name a model outside the current picker. */
export const describeModel = (id: string): Pick<ImageModel, 'icon' | 'title'> => {
  const model = findIn(availableModels, id)
  if (model) {
    return model
  }
  const traits = findModelTraits(id)
  return {
    title: traits?.title ?? id,
    icon: traits?.icon,
  }
}
export async function refreshImageCatalog() {
  try {
    const response = await fetch(`${queryParameters.openrouter_host}/api/v1/images/models`, {signal: AbortSignal.timeout(12_000)})
    if (!response.ok) {
      throw new Error(`Image catalog returned HTTP ${response.status}.`)
    }
    const entries = parseImageCatalog(await response.json())
    live.clear()
    for (const entry of entries) {
      live.set(entry.id, entry)
    }
    const now = new Date
    catalogStore.set({
      source: 'live',
      updatedAt: now.toISOString(),
      error: live.size < bundled.size ? 'Some models are using bundled capabilities.' : '',
    })
  } catch {
    live.clear()
    catalogStore.set({
      source: 'snapshot',
      updatedAt: snapshot.retrievedAt,
      error: 'Live discovery is unavailable; using the bundled capabilities.',
    })
  }
}

export type {GenerationSettings} from './base/ImageModel.ts'

export {ImageModel} from './base/ImageModel.ts'

export type {InputImageLimits} from './inputLimits.ts'

export {defaultInputLimits} from './inputLimits.ts'
