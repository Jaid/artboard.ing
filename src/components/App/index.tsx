import {HotkeysProvider} from '@tanstack/react-hotkeys'
import {useEffect, useSyncExternalStore} from 'react'
import {Group, Panel, Separator} from 'react-resizable-panels'

import CollectionDialog from '#component/CollectionDialog'
import ContextMenu from '#component/ContextMenu'
import DropOverlay from '#component/DropOverlay'
import ExportDialog from '#component/ExportDialog'
import LayersPanel from '#component/LayersPanel'
import Notices from '#component/Notices'
import PromptPanel from '#component/PromptPanel'
import Viewport from '#component/Viewport'
import ZoomIndicator from '#component/ZoomIndicator'
import {fitViewToFrame, setModel} from '#src/lib/actions.ts'
import {persistenceStore, startAutosave} from '#src/lib/autosave.ts'
import {installDebugHandle} from '#src/lib/debug.ts'
import {refreshImageCatalog} from '#src/lib/models/index.ts'
import {notifyError} from '#src/lib/notices.ts'
import {shortcuts} from '#src/lib/shortcuts.ts'
import {editorStore} from '#src/lib/state.ts'
import {useStore} from '#src/lib/store/index.ts'
import {initializeTheme} from '#src/lib/theme.ts'
import {useWorkspaceShortcuts} from '#src/lib/useWorkspaceShortcuts.ts'
import {viewportReady} from '#src/lib/viewport.ts'
import {searchParams} from '#src/queryParameters.ts'

import css from './style.module.sass'

let initialized = false
async function initialize() {
  if (initialized) {
    return
  }
  initialized = true
  initializeTheme()
  if (import.meta.env.DEV || searchParams.get('debug') === 'true') {
    installDebugHandle()
  }
  refreshImageCatalog().then(() => setModel(editorStore.state.modelId)).catch(notifyError)
  const restored = await startAutosave()
  await viewportReady
  if (!restored) {
    fitViewToFrame()
  }
}
const query = '(max-width: 1000px)'
const subscribe = (callback: () => void) => {
  if (typeof matchMedia !== 'function') {
    return () => {}
  }
  const media = matchMedia(query)
  media.addEventListener('change', callback)
  return () => media.removeEventListener('change', callback)
}
// Text fields keep their editing shortcuts, including undo and redo. Generate opts in separately.
const defaultOptions = {hotkey: {
  ignoreInputs: true,
  ignoreDefaultPrevented: true,
}}
export default function App() {
  const hydrated = useStore(persistenceStore, state => state.hydrated)
  useEffect(() => {
    initialize().catch(notifyError)
  }, [])
  return <HotkeysProvider appHotkeys={shortcuts} defaultOptions={defaultOptions} enabled={hydrated} scope='workspace'>
    <Workspace hydrated={hydrated} />
  </HotkeysProvider>
}
function Workspace({hydrated}: {hydrated: boolean}) {
  useWorkspaceShortcuts()
  const stacked = useSyncExternalStore(subscribe, () => typeof matchMedia === 'function' && matchMedia(query).matches, () => false)
  return <div className={css.container} aria-busy={!hydrated}>
    <div className={css.group} inert={!hydrated}>
      <Group key={stacked ? 'stacked' : 'split'} className={css.group} orientation={stacked ? 'vertical' : 'horizontal'}>
        <Panel className={css.pane} defaultSize={stacked ? '50%' : '42%'} minSize={stacked ? '240px' : '350px'}><PromptPanel /><DropOverlay target='editor' /></Panel>
        <Separator className={css.separator} />
        <Panel className={css.pane} minSize={stacked ? '240px' : '380px'}><HotkeysProvider scope='canvas'><div className={css.canvasPane} data-drop-target='canvas'><div className={css.stage}><Viewport /><ZoomIndicator /><Notices /><DropOverlay target='canvas' /></div><LayersPanel /></div></HotkeysProvider></Panel>
      </Group>
    </div>
    {!hydrated && <div className={css.loading} role='status'>Opening your workspace…</div>}
    <ContextMenu />
    <CollectionDialog />
    <ExportDialog />
  </div>
}
