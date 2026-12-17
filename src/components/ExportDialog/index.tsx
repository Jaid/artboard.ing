import type {ExportScope, ExportSource} from '#src/lib/exporting.ts'
import type {Ingredient} from '#src/lib/state.ts'
import type {ReactNode} from 'react'

import {X} from 'lucide-react'
import {useEffect, useRef} from 'react'

import IconButton from '#component/IconButton'
import {closeExportDialog, copyImage, describeExportFormat, exportDialogStore, exportImage, exportIngredient, getExportFormats, getExportPlan, getExportRegion} from '#src/lib/exporting.ts'
import {getErrorMessage} from '#src/lib/notices.ts'
import {useExclusiveScope} from '#src/lib/shortcuts.ts'
import {editorStore, projectStore} from '#src/lib/state.ts'
import {useStore} from '#src/lib/store/index.ts'
import {useAsset} from '#src/lib/useAsset.ts'
import {useBusyAction} from '#src/lib/useBusyAction.ts'

import css from './style.module.sass'

/** Raster export of the canvas or a collection image, opened through “Export…” in the menu of a collection tile. */
export default function ExportDialog() {
  const dialog = useRef<HTMLDialogElement>(null)
  const open = useStore(exportDialogStore, state => state.open)
  const index = useStore(exportDialogStore, state => state.index)
  const ingredient = useStore(projectStore, state => (index ? state.ingredients.find(item => item.index === index) : undefined))
  // An item removed while its export is open leaves nothing to export.
  const shown = open && (index === 0 || Boolean(ingredient))
  useExclusiveScope('export', shown)
  useEffect(() => {
    if (open && !shown) {
      closeExportDialog()
    }
  }, [open, shown])
  useEffect(() => {
    const element = dialog.current
    if (!element) {
      return
    }
    if (shown && !element.open) {
      element.showModal()
    } else if (!shown && element.open) {
      element.close()
    }
  }, [shown])
  return <dialog
    className={css.dialog} aria-label='Export image' data-testid='export-dialog' ref={dialog} onClick={event => {
      if (event.target === event.currentTarget) {
        closeExportDialog()
      }
    }} onClose={closeExportDialog}
  >
    {shown && <>
      <header className={css.header}><h2>Export image</h2><IconButton className={css.close} aria-label='Close export' icon={X} size={18} title='Close · Esc' onClick={closeExportDialog} /></header>
      {ingredient ? <IngredientExport key={ingredient.id} ingredient={ingredient} /> : <CanvasExport />}
    </>}
  </dialog>
}

function Dimensions({width, height}: {
  height: number
  width: number
}) {
  return <output className={css.dimensions}>{width.toLocaleString()} × {height.toLocaleString()} px · {(width * height / 1e6).toFixed(1)} MP</output>
}
/** Saves the export in every format the browser can encode or copies it. `children` come first among the save buttons. */
function ExportActions({busyText, children, disabled, source}: {
  busyText: string
  children?: ReactNode
  disabled: boolean
  source: ExportSource
}) {
  const {busy, run} = useBusyAction()
  const enabled = !disabled && !busy
  return <>
    <div className={css.formats}>
      {children}
      {getExportFormats().map(format => <button key={format.id} data-format={format.id} disabled={!enabled} title={describeExportFormat(format)} type='button' onClick={() => run(() => exportImage(source, format))}>Save {format.title}</button>)}
    </div>
    <button disabled={!enabled} type='button' onClick={() => run(() => copyImage(source))}>Copy PNG to clipboard</button>
    {busy && <p role='status'>{busyText}</p>}
  </>
}
/** the canvas within the frame or around all artwork, at a chosen resolution */
function CanvasExport() {
  const scope = useStore(exportDialogStore, state => state.scope)
  const allowDownsample = useStore(exportDialogStore, state => state.allowDownsample)
  const setAllowDownsample = (value: boolean) => exportDialogStore.set({allowDownsample: value})
  const layers = useStore(projectStore, state => state.layers)
  const editor = useStore(editorStore)
  let plan: ReturnType<typeof getExportPlan> | null = null
  let planError = ''
  try {
    const region = getExportRegion(scope)
    plan = region && layers.some(layer => layer.visible) ? getExportPlan(layers, region, {
      mode: editor.exportMode,
      scale: editor.exportScale,
    }) : null
  } catch (error) {
    planError = getErrorMessage(error)
  }
  const source: ExportSource = {
    scope,
    policy: {
      mode: editor.exportMode,
      scale: editor.exportScale,
      allowDownsample,
    },
  }
  return <>
    <p>The editable project always retains original image pixels.</p>
    <label>Region<select
      aria-label='Export region' value={scope} onChange={event => exportDialogStore.set({
        scope: event.currentTarget.value as ExportScope,
        allowDownsample: false,
      })}
    ><option value='frame'>{editor.frameEnabled ? 'Current frame · ![0]' : 'Generation area · ![0]'}</option><option value='content'>All visible artwork</option></select></label>
    <label>Resolution<select
      aria-label='Export resolution policy' value={editor.exportMode} onChange={event => {
        editorStore.set({exportMode: event.currentTarget.value as typeof editor.exportMode})
        setAllowDownsample(false)
      }}
    ><option value='detail'>Preserve the highest local detail</option><option value='canvas'>Canvas scale · 1 pixel per world unit</option><option value='custom'>Custom scale</option></select></label>
    {editor.exportMode === 'custom' && <label>Scale<input
      aria-label='Custom export scale' max={64} min={0.01} step={0.25} type='number' value={editor.exportScale} onChange={event => {
        const scale = Number(event.currentTarget.value)
        if (scale > 0 && scale <= 64) {
          editorStore.set({exportScale: scale})
        }
      }}
    /></label>}
    {plan && <Dimensions height={plan.height} width={plan.width} />}
    {!plan && !planError && <p role='status'>There is no visible artwork to export yet.</p>}
    {planError && <p role='alert'>{planError}</p>}
    {plan?.limited && <div className={css.warning}><p>Full detail needs {plan.requestedWidth.toLocaleString()} × {plan.requestedHeight.toLocaleString()} px. This exceeds the 67-megapixel or 16,384-pixel edge limit.</p><label><input checked={allowDownsample} type='checkbox' onChange={event => setAllowDownsample(event.currentTarget.checked)} />Allow the reduced dimensions shown above</label></div>}
    <ExportActions busyText='Rendering native-resolution artwork…' disabled={!plan || plan.limited && !allowDownsample} source={source} />
  </>
}
/** a collection image at its own pixels, or its stored file as is */
function IngredientExport({ingredient}: {ingredient: Ingredient}) {
  const asset = useAsset(ingredient.assetId)
  return <>
    <p><strong className={css.subject}>![{ingredient.index}] · {ingredient.name}</strong><br />Re-encoded at its own resolution, or saved as the very file the project stores.</p>
    {asset ? <Dimensions height={asset.height} width={asset.width} /> : <p role='alert'>The image of ![{ingredient.index}] is not loaded.</p>}
    <ExportActions busyText='Encoding the image…' disabled={!asset} source={{ingredient}}>
      <button disabled={!asset} title={asset ? `${asset.blob.type} · not re-encoded` : undefined} type='button' onClick={() => exportIngredient(ingredient)}>Save original file</button>
    </ExportActions>
  </>
}
