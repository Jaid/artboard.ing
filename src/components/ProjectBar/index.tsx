import type {Theme} from '#src/lib/theme.ts'

import {useRef} from 'react'

import ShortcutOverview from '#component/ShortcutOverview'
import {notify} from '#src/lib/notices.ts'
import {useNativeOverlay} from '#src/lib/shortcuts.ts'
import {useStore} from '#src/lib/store/index.ts'
import {applyTheme, themeStore} from '#src/lib/theme.ts'
import {useBusyAction} from '#src/lib/useBusyAction.ts'
import {newProject, openPortableProject, savePortableProject} from '#src/lib/workspaceIO.ts'

import css from './style.module.sass'

export default function ProjectBar() {
  const input = useRef<HTMLInputElement>(null)
  const confirmation = useRef<HTMLDialogElement>(null)
  const {onBeforeToggle} = useNativeOverlay('newProject')
  const {busy, run} = useBusyAction()
  const theme = useStore(themeStore, state => state.theme)
  return <nav className={css.bar} aria-label='Project actions'>
    <button disabled={busy} title='Start an empty project' type='button' onClick={() => confirmation.current?.showModal()}>New</button>
    <button disabled={busy} title='Open an editable project' type='button' onClick={() => input.current?.click()}>Open</button>
    <button disabled={busy} title='Save an editable copy with original images' type='button' onClick={() => run(savePortableProject)}>Save project</button>
    <select aria-label='Color scheme' value={theme} onChange={event => applyTheme(event.currentTarget.value as Theme)}><option value='dark'>Dark</option><option value='light'>Light</option><option value='system'>System</option></select>
    <ShortcutOverview />
    <input
      accept='.artboarding' aria-label='Open project file' hidden type='file' ref={input} onChange={event => {
        const file = event.currentTarget.files?.[0]
        event.currentTarget.value = ''
        if (file && confirm('Open this project? Save a project copy first to preserve your current prompt and view settings.')) {
          run(async () => {
            await openPortableProject(file)
            notify('success', 'Project opened.')
          })
        }
      }}
    />
    <dialog className={css.dialog} aria-label='New project' ref={confirmation} onBeforeToggle={onBeforeToggle}>
      <h2>Start a new project?</h2>
      <p>This replaces the canvas, references, prompt, undo history and autosave with an empty project. Save a copy first to keep your work. API settings are unchanged.</p>
      <button type='button' onClick={() => confirmation.current?.close()}>Cancel</button>
      <button
        disabled={busy} type='button' onClick={() => run(async () => {
          await savePortableProject()
          await newProject()
          confirmation.current?.close()
        })}
      >Save a copy, then start new</button>
      <button
        disabled={busy} type='button' onClick={() => run(async () => {
          await newProject()
          confirmation.current?.close()
          notify('success', 'New project started.')
        })}
      >Start new project</button>
    </dialog>
  </nav>
}
