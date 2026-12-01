import type {CanvasJob, CollectionJob, Ingredient} from '#src/lib/state.ts'
import type {ThumbnailFit} from '#src/lib/thumbnailFit.ts'
import type {CSSProperties, MouseEvent, ReactNode} from 'react'

import {RotateCw, X} from 'lucide-react'
import {useEffect, useId, useRef, useState, useSyncExternalStore} from 'react'

import {addIngredients} from '#src/lib/actions.ts'
import {assets} from '#src/lib/assets.ts'
import {describeUsage, kindTitles} from '#src/lib/collectionDetails.ts'
import {openCollectionDialog} from '#src/lib/collectionDialog.ts'
import {getReferenceText, startIngredientDrag, startReferenceDrag} from '#src/lib/collectionDrag.ts'
import {setHoveredCollectionIndex} from '#src/lib/collectionHover.ts'
import {renderRegion} from '#src/lib/composite.ts'
import {openCollectionMenu} from '#src/lib/contextMenu.ts'
import {pickImageFiles} from '#src/lib/filePicker.ts'
import {dismissJob, transformIngredient} from '#src/lib/generation.ts'
import {describeModel, getModel} from '#src/lib/models/index.ts'
import {notifyError} from '#src/lib/notices.ts'
import {insertIntoPrompt} from '#src/lib/promptEditor.ts'
import {parseRatio} from '#src/lib/ratio.ts'
import {editorStore, projectStore} from '#src/lib/state.ts'
import {useStore} from '#src/lib/store/index.ts'
import {getThumbnailFit} from '#src/lib/thumbnailFit.ts'
import {findTransformPreset} from '#src/lib/transformPresets.ts'
import {useElapsedSeconds} from '#src/lib/useElapsedSeconds.ts'
import {useGenerationRegion} from '#src/lib/useGenerationRegion.ts'

import css from './style.module.sass'

const useAssetRevision = () => {
  const revision = useRef(0)
  return useSyncExternalStore(listener => assets.subscribe(() => {
    revision.current++
    listener()
  }), () => revision.current, () => 0)
}
const openMenu = (event: MouseEvent, index: number) => {
  event.preventDefault()
  openCollectionMenu(event.clientX, event.clientY, index)
}
/** pixels per tile pixel the frame view renders at, so it stays crisp on high-density screens */
const maxFrameViewDensity = 2
const fallbackTileHeight = 76
/** how long after its creation a collection item still counts as just arrived, in milliseconds */
const freshDuration = 2000
/** distance kept between an unrolled picture and the window edges */
const unrollMargin = 8

type Size = {
  height: number
  width: number
}

const clampToWindow = (value: number, size: number, limit: number) => Math.min(Math.max(value, unrollMargin), Math.max(unrollMargin, limit - size - unrollMargin))
/** where the uncropped picture goes: centered on the tile, as tall (or as wide) as the tile, kept inside the window */
const getUnrollRect = (tile: DOMRect, aspect: number, crop: NonNullable<ThumbnailFit['crop']>) => {
  const width = crop === 'horizontal' ? tile.height * aspect : tile.width
  const height = crop === 'horizontal' ? tile.height : tile.width / aspect
  return {
    left: clampToWindow(tile.left + (tile.width - width) / 2, width, innerWidth),
    top: clampToWindow(tile.top + (tile.height - height) / 2, height, innerHeight),
    width,
    height,
  }
}

type TileProps = {
  'aria-label': string
  /** draws the uncropped picture into a canvas instead of showing an image URL */
  drawUnrolled?: (canvas: HTMLCanvasElement, size: Size) => void
  /** whether the tile just arrived, so it materializes in place of its ghost */
  fresh?: boolean
  /** width ÷ height of the complete picture */
  fullAspect: number
  index: number
  kind: string
  media: ReactNode
  onDragStart: (dataTransfer: DataTransfer) => void
  testId: string
  tooltip: ReactNode
  /** URL of the uncropped picture */
  unrolledSource?: string
}

const addFiles = async () => {
  for (const item of await addIngredients(await pickImageFiles())) {
    insertIntoPrompt(getReferenceText(item))
  }
}

/**
 * The collection: the live frame view, then every numbered image as an equally tall thumbnail. Click opens its details; drag it into the prompt or onto the canvas.
 * Requested images stand at the end in the order they were requested, until their collection items take their place.
 */
export default function Ingredients() {
  const ingredients = useStore(projectStore, state => state.ingredients)
  const jobs = useStore(editorStore, state => state.jobs)
  const assetRevision = useAssetRevision()
  // Failed shots for the canvas report on the canvas; only failed transforms have no other place.
  const pending = jobs.filter(job => job.target === 'collection' || job.status === 'running')
  return <section className={css.container} aria-label='Image collection' data-testid='ingredients'>
    <div className={css.grid}>
      <FrameView assetRevision={assetRevision} />
      {ingredients.map(ingredient => <IngredientTile key={ingredient.id} ingredient={ingredient} />)}
      {pending.map(job => (job.target === 'collection' ? <TransformJobTile key={job.id} job={job} /> : <GenerationJobTile key={job.id} job={job} />))}
      {!ingredients.length && !pending.length && <button className={css.empty} type='button' onClick={() => void addFiles().catch(notifyError)}>Drop, paste or choose images for the collection</button>}
    </div>
  </section>
}

/** the number of a collection tile on the badge color of its kind, for use outside of the tile */
export function CollectionNumber({index, kind}: {
  index: number
  kind: string
}) {
  return <span className={css.badge} data-kind={kind}>{index}</span>
}
/** A collection tile. Hovering it reveals a rich tooltip above it and, if the thumbnail is cropped, the complete picture in place. */
function Tile({drawUnrolled, fresh, fullAspect, index, kind, media, onDragStart, testId, tooltip, unrolledSource, ...props}: TileProps) {
  const fit = getThumbnailFit(fullAspect, 1)
  const tooltipId = `collection-tooltip-${useId()}`
  const tileRef = useRef<HTMLDivElement>(null)
  const unrollRef = useRef<HTMLElement | null>(null)
  const setUnrollElement = (element: HTMLElement | null) => {
    unrollRef.current = element
  }
  const tooltipRef = useRef<HTMLDivElement>(null)
  const canUnroll = Boolean(fit.crop && (unrolledSource || drawUnrolled))
  const unroll = () => {
    const tile = tileRef.current
    const element = unrollRef.current
    if (!tile || !element || !fit.crop || element.matches(':popover-open')) {
      return
    }
    const rect = getUnrollRect(tile.getBoundingClientRect(), fullAspect, fit.crop)
    Object.assign(element.style, {
      left: `${rect.left}px`,
      top: `${rect.top}px`,
      width: `${rect.width}px`,
      height: `${rect.height}px`,
    })
    // The tooltip keeps clear of a picture that grows above and below the tile.
    tooltipRef.current?.style.setProperty('--unroll-overflow', `${Math.max(0, (rect.height - tile.offsetHeight) / 2)}px`)
    if (element instanceof HTMLCanvasElement && drawUnrolled) {
      drawUnrolled(element, rect)
    }
    element.showPopover()
  }
  const rollUp = () => {
    if (unrollRef.current?.matches(':popover-open')) {
      unrollRef.current.hidePopover()
    }
  }
  const leave = () => {
    rollUp()
    if (editorStore.state.hoveredCollectionIndex === index) {
      setHoveredCollectionIndex(null)
    }
  }
  // A tile that disappears while hovered must not leave its highlights behind.
  useEffect(() => () => {
    if (editorStore.state.hoveredCollectionIndex === index) {
      setHoveredCollectionIndex(null)
    }
  }, [index])
  return <div
    className={css.tile}
    data-crop={fit.crop}
    data-fresh={fresh || undefined}
    data-index={index}
    data-kind={kind}
    data-testid={testId}
    draggable
    style={{aspectRatio: String(fit.aspect)}}
    ref={tileRef}
    onContextMenu={event => {
      leave()
      openMenu(event, index)
    }}
    onDragStart={event => {
      leave()
      onDragStart(event.dataTransfer)
    }}
    onPointerEnter={() => {
      setHoveredCollectionIndex(index)
      if (canUnroll) {
        unroll()
      }
    }}
    onPointerLeave={leave}
  >
    <button
      className={css.open}
      aria-haspopup='dialog'
      aria-label={props['aria-label']}
      interestfor={tooltipId}
      type='button'
      onClick={() => {
        leave()
        openCollectionDialog(index)
      }}
    >
      {media}
      <span className={css.number}>{index}</span>
    </button>
    {canUnroll && (unrolledSource ? <img
      className={css.unroll} alt='' data-testid='unrolled' draggable={false} popover='manual' src={unrolledSource} ref={setUnrollElement}
    /> : <canvas className={css.unroll} aria-hidden data-testid='unrolled' popover='manual' ref={setUnrollElement} />)}
    <div id={tooltipId} className={css.tooltip} popover='hint' role='tooltip' ref={tooltipRef}>{tooltip}</div>
  </div>
}
function TooltipContent({index, kind, title, details}: {
  details: ReadonlyArray<string>
  index: number
  kind: string
  title: string
}) {
  return <>
    <span className={css.tooltipTitle}><CollectionNumber index={index} kind={kind} /><strong>{title}</strong></span>
    {details.map(detail => <span key={detail} className={css.tooltipDetail}>{detail}</span>)}
  </>
}
/** Position 0 of the collection: a live view of `![0]`, the canvas inside the frame (or all artwork while the frame is off). */
function FrameView({assetRevision}: {assetRevision: number}) {
  const canvasRef = useRef<HTMLCanvasElement>(null)
  const layers = useStore(projectStore, state => state.layers)
  const frameEnabled = useStore(editorStore, state => state.frameEnabled)
  const region = useGenerationRegion().frame
  const fit = getThumbnailFit(region.width, region.height)
  // Renders at most once per animation frame, so dragging the frame or a layer stays smooth.
  useEffect(() => {
    const id = requestAnimationFrame(() => {
      const target = canvasRef.current
      if (!target || !(region.width > 0 && region.height > 0)) {
        return
      }
      try {
        const density = Math.min(devicePixelRatio || 1, maxFrameViewDensity)
        const tileHeight = target.clientHeight || fallbackTileHeight
        const tileWidth = target.clientWidth || tileHeight * fit.aspect
        // The tile crops like object-fit: cover, so the region is scaled until it covers both tile dimensions.
        const scale = Math.max(tileWidth * density / region.width, tileHeight * density / region.height)
        const {canvas} = renderRegion({
          layers,
          region,
          size: {
            width: Math.max(1, Math.round(region.width * scale)),
            height: Math.max(1, Math.round(region.height * scale)),
          },
          measureEmpty: false,
        })
        target.width = canvas.width
        target.height = canvas.height
        target.getContext('2d')?.drawImage(canvas, 0, 0)
      } catch {
        // Without a working 2D canvas the tile keeps its last picture; the viewport reports rendering errors.
      }
    })
    return () => cancelAnimationFrame(id)
  }, [layers, region, fit.aspect, assetRevision])
  const drawUnrolled = (target: HTMLCanvasElement, size: Size) => {
    try {
      const density = Math.min(devicePixelRatio || 1, maxFrameViewDensity)
      const {canvas} = renderRegion({
        layers,
        region,
        size: {
          width: Math.max(1, Math.round(size.width * density)),
          height: Math.max(1, Math.round(size.height * density)),
        },
        measureEmpty: false,
      })
      target.width = canvas.width
      target.height = canvas.height
      target.getContext('2d')?.drawImage(canvas, 0, 0)
    } catch {
      // The unrolled view is a convenience; the tile itself still shows the cropped picture.
    }
  }
  const area = frameEnabled ? 'canvas inside the frame' : 'all canvas artwork'
  return <Tile
    aria-label={`Show ![0] · ${area}`}
    drawUnrolled={drawUnrolled}
    fullAspect={region.width / region.height}
    index={0}
    kind='canvas'
    media={<canvas aria-hidden ref={canvasRef} />}
    testId='frame-view'
    tooltip={<TooltipContent details={[`Live view of the ${frameEnabled ? 'canvas inside the frame' : 'generation area spanning all artwork'}`, 'Drag it into the prompt to reference it', 'Click to enlarge it, right-click to export']} index={0} kind='canvas' title={frameEnabled ? 'Canvas inside the frame' : 'All canvas artwork'} />}
    onDragStart={dataTransfer => startReferenceDrag(dataTransfer, 0)}
  />
}
function IngredientTile({ingredient}: {ingredient: Ingredient}) {
  const asset = assets.get(ingredient.assetId)
  const layers = useStore(projectStore, state => state.layers)
  const kind = ingredient.kind
  const reference = getReferenceText(ingredient)
  // Only an item that was just added materializes; restored projects and undo steps show their tiles right away.
  const [fresh] = useState(() => Date.now() - ingredient.createdAt < freshDuration)
  return <Tile
    aria-label={`Show ${reference} · ${ingredient.name}`}
    fresh={fresh}
    fullAspect={asset ? asset.width / asset.height : 1}
    index={ingredient.index}
    kind={kind}
    media={ingredient.thumbnail && <img alt='' draggable={false} src={ingredient.thumbnail} />}
    testId='ingredient'
    tooltip={<TooltipContent details={[[kindTitles[kind], asset && `${asset.width} × ${asset.height} px`].filter(Boolean).join(' · '), describeUsage(layers, ingredient.assetId), 'Drag it into the prompt to reference it, or onto the canvas to place a copy', 'Click for details, right-click for actions']} index={ingredient.index} kind={kind} title={ingredient.name} />}
    unrolledSource={asset?.url ?? (ingredient.thumbnail || undefined)}
    onDragStart={dataTransfer => startIngredientDrag(dataTransfer, ingredient)}
  />
}
/**
 * A requested image on its way into the collection, shaped like its frame and glowing like the overlay above that frame.
 * The logo of the model pulses in the middle, the captured canvas shines through as a ghost once it is known, and the collection item takes its place the moment the image arrives.
 */
function GenerationJobTile({job}: {job: CanvasJob}) {
  const seconds = useElapsedSeconds(job.startedAt, true)
  const model = describeModel(job.modelId)
  const canvas = job.inputs?.canvasAssetId === undefined ? undefined : assets.get(job.inputs.canvasAssetId)
  return <div
    className={css.ghost}
    aria-busy
    aria-label={`Generating with ${model.title} · ${seconds} s`}
    data-kind='generated'
    data-testid='generation-job'
    role='group'
    style={{aspectRatio: String(getThumbnailFit(job.rect.width, job.rect.height).aspect)}}
    title={`${job.prompt.trim().split('\n')[0]}\n${model.title}`}
  >
    {canvas && <img className={css.ghostCanvas} alt='' draggable={false} src={canvas.url} />}
    <span className={css.ghostAurora} />
    {model.icon && <span className={css.ghostLogo} data-testid='generation-job-logo'><span style={{'--icon': `url("${model.icon.url}")`} as CSSProperties} /></span>}
    <span className={css.ghostScan} />
    <span className={css.ghostRing} />
    <span className={css.ghostStatus}><span className={css.spinner} />{seconds} s</span>
    <span className={css.pendingActions}><button className={css.pendingButton} aria-label='Cancel shot' title='Cancel this shot' type='button' onClick={() => dismissJob(job.id)}><X size={11} /></button></span>
  </div>
}
/** A transform that is running or has failed, shaped like the requested ratio. Once done, the new collection item takes its place. */
function TransformJobTile({job}: {job: CollectionJob}) {
  const running = job.status === 'running'
  const seconds = useElapsedSeconds(job.startedAt, running)
  const source = useStore(projectStore, state => state.ingredients.find(item => item.id === job.sourceIngredientId))
  const title = `${findTransformPreset(job.presetId)?.title ?? 'Transform'}${source ? ` of ${getReferenceText(source)}` : ''}`
  const retry = () => {
    dismissJob(job.id)
    transformIngredient(job.sourceIngredientId, job.presetId).catch(notifyError)
  }
  return <div
    className={css.pending}
    aria-busy={running}
    aria-label={running ? `${title} · ${getModel(job.modelId).title} · ${seconds} s` : `${title} failed: ${job.error ?? 'unknown error'}`}
    data-kind='generated'
    data-status={job.status}
    data-testid='transform-job'
    role='group'
    style={{aspectRatio: String(getThumbnailFit(parseRatio(job.ratio), 1).aspect)}}
    title={running ? `${title} · ${getModel(job.modelId).title}` : job.error}
  >
    {source?.thumbnail && <img className={css.pendingSource} alt='' draggable={false} src={source.thumbnail} />}
    <span className={css.pendingStatus}>{running ? <><span className={css.spinner} />{seconds} s</> : 'Failed'}</span>
    <span className={css.pendingActions}>
      {!running && source && <button className={css.pendingButton} aria-label='Retry' title='Retry with the current model settings' type='button' onClick={retry}><RotateCw size={11} /></button>}
      <button className={css.pendingButton} aria-label={running ? 'Cancel transform' : 'Dismiss'} title={running ? 'Cancel transform' : 'Dismiss'} type='button' onClick={() => dismissJob(job.id)}><X size={11} /></button>
    </span>
  </div>
}
