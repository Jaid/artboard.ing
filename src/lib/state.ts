import type {Adjustments} from './adjustments/index.ts'
import type {Placement} from './alignment/align.ts'
import type {Rect} from './geometry.ts'
import type {MaskSettings} from './mask.ts'
import type {Flip, Rotation} from './orientation.ts'
import type {RatioString} from './ratio.ts'

import queryParameters, {customModelIds, modelOverrides} from '#src/queryParameters.ts'

import {rectFromCenter, sizeFromArea} from './geometry.ts'
import {getModel} from './models/index.ts'
import {getModelSettings} from './models/settings.ts'
import {closestRatio, isRatioString, parseRatio} from './ratio.ts'
import {HistoryStore, Store} from './store/index.ts'

export type LayerKind = 'generated' | 'import'

export type GenerationEvidence = {
  /** the background mode sent, absent for models without one and for captures from before it existed */
  background?: string
  canvasAssetId?: string
  capturedAt: number
  compiledPrompt: string
  cost?: number
  demo?: boolean
  frame: Rect
  id: string
  modelId: string
  outputAssetId: string
  prompt: string
  quality: string
  ratio: string
  referenceAssetIds: Array<string>
  resolution: string
}

/** what a generation sends besides its model settings: the prompt as the model receives it and the input images, the captured canvas first */
export type GenerationInputs = Pick<GenerationEvidence, 'canvasAssetId' | 'compiledPrompt' | 'referenceAssetIds'>

/** the request capture of a generated collection image; transforms have no frame, because their result lands in the collection */
export type IngredientEvidence = Omit<GenerationEvidence, 'frame'> & Partial<Pick<GenerationEvidence, 'frame'>>

/** cached registration of a generated output against its captured canvas input */
export type LayerAlignment = Placement & {
  /** whether the registration is reliable enough to move the content; otherwise the layer stays in place */
  applied: boolean
}

/** one shot of a generation request; rerolls add further revisions with the same prompt and input images */
export type GenerationRevision = {
  alignment?: LayerAlignment
  assetId: string
  evidence: GenerationEvidence
  modelId?: string
}

export type Layer = MaskSettings & {
  /** color adjustments, applied non-destructively by the compositor */
  adjustments?: Adjustments
  /** computed once on demand and kept, so toggling content-aware alignment is instant */
  alignment?: LayerAlignment
  assetId: string
  /** whether a generated layer’s content is registered onto the canvas it was generated from */
  contentAware?: boolean
  createdAt: number
  evidence?: GenerationEvidence
  id: string
  kind: LayerKind
  /** generation metadata */
  modelId?: string
  name: string
  /** 0–1, fully opaque when absent */
  opacity?: number
  /** placement in world units */
  rect: Rect
  /** index of the shown revision in `revisions` */
  revision?: number
  /**
   * every shot of this generation in creation order, present once it was rerolled
   *
   * The top-level assetId, evidence, modelId and alignment always describe the shown revision; its slot in this list may lag behind and is refreshed on every switch.
   */
  revisions?: ReadonlyArray<GenerationRevision>
  rotation?: number
  visible: boolean
}

export type Ingredient = {
  /** the shown image; while a rotation or flip is applied, it holds the transformed pixels of `sourceAssetId` */
  assetId: string
  createdAt: number
  /** request that produced the raw image, even if this entry was recreated from a reoriented canvas layer */
  evidence?: IngredientEvidence
  /** flip applied after the rotation, along the axes of the rotated image; absent means none */
  flip?: Exclude<Flip, 'none'>
  id: string
  /** stable number used in prompt references like ![1] */
  index: number
  kind: 'generated' | 'import' | 'snapshot'
  name: string
  /** clockwise rotation in degrees; absent means 0 */
  rotation?: Exclude<Rotation, 0>
  /** the untransformed image, present exactly while a rotation or flip is applied */
  sourceAssetId?: string
  /** small WebP data URL for editor hovers */
  thumbnail: string
}

/** everything that participates in undo/redo */
export type ProjectDocument = {
  ingredients: ReadonlyArray<Ingredient>
  /** bottom to top; the first layer is the background layer */
  layers: ReadonlyArray<Layer>
  /** the number the next collection entry gets; numbers are never reused */
  nextIngredientIndex: number
}

export type View = {
  scale: number
  /** screen offset of the world origin in CSS pixels */
  x: number
  y: number
}

export type JobStatus = 'failed' | 'running'

/** where the result of a job lands */
export type JobTarget = {
  /** the inputs the shot is sent with, known once they are prepared; until then the layer it lands in may still change */
  inputs?: GenerationInputs
  /**
   * the generated layer the result lands in: an existing one gets another revision, otherwise the layer is created with this ID
   *
   * The shots of one generation share it, so whichever finishes first creates the layer and the others become its alternatives. Rerolls use the ID of the rerolled layer, and a generation with the very same context as an existing layer or other shots joins theirs.
   */
  layerId: string
  /** the captured frame the result is placed in */
  rect: Rect
  target: 'canvas'
} | {
  presetId: string
  ratio: RatioString
  /** the collection image the transform preset is applied to */
  sourceIngredientId: string
  target: 'collection'
}

export type Job = JobTarget & {
  controller: AbortController
  error?: string
  id: string
  modelId: string
  prompt: string
  startedAt: number
  status: JobStatus
}

export type CanvasJob = Extract<Job, {target: 'canvas'}>

export type CollectionJob = Extract<Job, {target: 'collection'}>

export type Notice = {
  id: string
  kind: 'error' | 'info' | 'success'
  text: string
}

export type EditorState = {
  /** background mode like “transparent”, empty for models without one */
  background: string
  demoMode: boolean
  exportMode: 'canvas' | 'custom' | 'detail'
  exportScale: number
  frame: Rect
  /** When off, generations span all canvas content, covered by the closest supported ratio. */
  frameEnabled: boolean
  generationHover: boolean
  /** collection number of the hovered collection tile; 0 is the live frame view */
  hoveredCollectionIndex: number | null
  hoveredLayerId: string | null
  jobs: ReadonlyArray<Job>
  layersPanelOpen: boolean
  modelId: string
  notices: ReadonlyArray<Notice>
  prompt: string
  quality: string
  ratio: RatioString
  resolution: string
  selectedLayerId: string | null
  /** USD spent in this browser session */
  sessionCost: number
  /** images requested per click on Generate (and per reroll), 1–8; they land in one layer as alternatives */
  shots: number
  tool: 'frame' | 'image' | 'mask'
  view: View
}

export const defaultFrameArea = 1024 * 1024

export const createFrame = (ratio: RatioString, center = {
  x: 0,
  y: 0,
}, area = defaultFrameArea): Rect => rectFromCenter(center, sizeFromArea(area, parseRatio(ratio)))

const initialModel = getModel(customModelIds.at(0) ?? queryParameters.model)
const resolveInitialRatio = (): RatioString => {
  const requested = queryParameters.ratio
  if (isRatioString(requested) && initialModel.supportsRatio(requested)) {
    return requested
  }
  const aspect = isRatioString(requested) ? parseRatio(requested) : 1
  return closestRatio(aspect, initialModel.aspectRatios)
}
const initialRatio = resolveInitialRatio()

export const createInitialEditorState = (): EditorState => ({
  tool: 'frame',
  hoveredLayerId: null,
  hoveredCollectionIndex: null,
  generationHover: false,
  demoMode: false,
  exportMode: 'detail',
  exportScale: 1,
  frame: createFrame(initialRatio, {
    x: 512,
    y: 512,
  }),
  frameEnabled: true,
  jobs: [],
  // On small screens the panel would cover the frame, so it starts collapsed there.
  layersPanelOpen: typeof innerWidth === 'undefined' || innerWidth >= 900,
  modelId: initialModel.id,
  notices: [],
  prompt: queryParameters.prompt,
  ...getModelSettings(initialModel, modelOverrides),
  ratio: initialRatio,
  selectedLayerId: null,
  sessionCost: 0,
  shots: queryParameters.shots,
  view: {
    x: 0,
    y: 0,
    scale: 0.5,
  },
})

export const createEmptyDocument = (): ProjectDocument => ({
  layers: [],
  ingredients: [],
  nextIngredientIndex: 1,
})

export const defaultGeneratedMask: MaskSettings = {
  area: queryParameters.area,
  feather: queryParameters.feather,
}

export const defaultImportedMask: MaskSettings = {
  area: 1,
  feather: 0,
}

export const projectStore = new HistoryStore<ProjectDocument>(createEmptyDocument())

export const editorStore = new Store<EditorState>(createInitialEditorState())
