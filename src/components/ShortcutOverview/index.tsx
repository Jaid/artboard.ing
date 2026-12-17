import {useFormatForAria, useHotkey} from '@tanstack/react-hotkeys'
import {Keyboard, X} from 'lucide-react'
import {useRef} from 'react'

import IconButton from '#component/IconButton'
import {shortcuts, useNativeOverlay, useShortcutLabels} from '#src/lib/shortcuts.ts'

import css from './style.module.sass'

const groups = Map.groupBy(Object.values(shortcuts), shortcut => shortcut.meta?.group)

export default function ShortcutOverview() {
  const dialog = useRef<HTMLDialogElement>(null)
  const {open, onBeforeToggle} = useNativeOverlay('shortcuts')
  const show = () => dialog.current?.showModal()
  const {label} = useShortcutLabels()
  const aria = useFormatForAria()
  useHotkey(shortcuts.help, show)
  return <>
    <IconButton aria-haspopup='dialog' aria-keyshortcuts={aria(shortcuts.help.hotkey)} aria-label='Keyboard shortcuts' icon={Keyboard} title={`Keyboard shortcuts · ${label(shortcuts.help)}`} onClick={show} />
    <dialog className={css.dialog} aria-label='Keyboard shortcuts' closedby='any' ref={dialog} onBeforeToggle={onBeforeToggle}>
      <header><h2>Keyboard shortcuts</h2><IconButton className={css.close} aria-label='Close shortcuts' icon={X} size={18} title={`Close · ${label(shortcuts.menuClose)}`} onClick={() => dialog.current?.close()} /></header>
      {open && <Bindings />}
    </dialog>
  </>
}

function Bindings() {
  const {bindings, format} = useShortcutLabels()
  return <>
    <div className={css.groups}>
      {[...groups].map(([group, entries]) => <section key={group}>
        <h3>{group}</h3>
        <dl>{entries.map(shortcut => <div key={shortcut.id}>
          <dt>{shortcut.meta?.name}</dt>
          <dd>{bindings(shortcut).map(binding => <kbd key={binding}>{binding}</kbd>)}</dd>
        </div>)}</dl>
      </section>)}
    </div>
    <p>Hold <kbd>{format('Shift')}</kbd> while dragging to disable snapping or while scrolling to pan instead of zooming.</p>
  </>
}
