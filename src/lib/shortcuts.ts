import type {AppHotkeyChordOptions, HotkeyChord} from '@tanstack/react-hotkeys'
import type {ToggleEvent} from 'react'

import {defineAppHotkeys, getHotkeyManager, resolveHotkeys, useFormatForDisplay} from '@tanstack/react-hotkeys'
import {useLayoutEffect, useState} from 'react'

const digits = ['1', '2', '3', '4', '5', '6', '7', '8', '9'] as const
// Extra bindings for the numpad when Num Lock is off and the browser reports navigation keys.
const numpad = digits.map(digit => `[Numpad${digit}]` as const)
const alternatives = (primary: HotkeyChord, ...alternates: Array<HotkeyChord>) => ({
  default: primary,
  alternates,
})
const group = (scope: string, title: string) => <T extends HotkeyChord | ReturnType<typeof alternatives>>(name: string, hotkey: T, options?: AppHotkeyChordOptions) => ({
  hotkey,
  scope,
  meta: {
    group: title,
    name,
  },
  options,
})
const workspace = group('workspace', 'Workspace')
const tools = group('workspace', 'Tools')
const view = group('canvas', 'View')
const canvas = group('canvas', 'Canvas')
const collection = group('collection', 'Collection details')
const menu = group('menu', 'Menus')

export const shortcuts = defineAppHotkeys({
  generate: workspace('Generate', 'Mod+Enter', {
    ignoreInputs: false,
    requireReset: true,
  }),
  undo: workspace('Undo', 'Mod+Z'),
  redo: workspace('Redo', alternatives('Mod+Shift+Z', 'Mod+Y')),
  help: workspace('Keyboard shortcuts', '?', {requireReset: true}),

  frameTool: tools('Frame tool', 'V'),
  imageTool: tools('Image tool', 'I'),
  maskTool: tools('Edit the selected mask', 'M'),
  deselect: tools('Deselect and return to Frame', 'Escape'),
  deleteLayer: tools('Delete selected layer', alternatives('Delete', 'Backspace'), {requireReset: true}),

  fitFrame: view('Show frame or generation area', 'F'),
  fitContent: view('Show all artwork', 'Shift+F'),
  zoomIn: view('Zoom in', alternatives('+', '=')),
  zoomOut: view('Zoom out', '-'),
  pan: view('Hold and drag to pan', 'Space'),

  nudge: canvas('Nudge frame, image or mask', alternatives('ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown')),
  nudgeFar: canvas('Nudge farther', alternatives('Shift+ArrowLeft', 'Shift+ArrowRight', 'Shift+ArrowUp', 'Shift+ArrowDown')),
  canvasMenu: canvas('Open canvas menu', alternatives('Shift+F10', 'ContextMenu')),

  previous: collection('Previous item', 'ArrowLeft'),
  next: collection('Next item', 'ArrowRight'),
  first: collection('Frame view or first revision', 'ArrowUp'),
  last: collection('Last item', 'ArrowDown'),
  compare: collection('Hold to preview an input (row or numpad)', alternatives(...digits, ...numpad)),

  // The focused menu owns navigation locally, including when it sits inside collection details.
  menuPrevious: menu('Previous action', 'ArrowUp'),
  menuNext: menu('Next action', 'ArrowDown'),
  menuFirst: menu('First action', 'Home'),
  menuLast: menu('Last action', 'End'),
  menuClose: menu('Close menu or dialog', 'Escape'),
})

export type Shortcut = typeof shortcuts[keyof typeof shortcuts]

/** Overlay components stay mounted while closed. Only suspend the workspace for as long as the overlay is visible. */
export const useExclusiveScope = (scope: string, open: boolean) => {
  useLayoutEffect(() => {
    if (open) {
      return getHotkeyManager().activateScope(scope, {exclusive: true})
    }
  }, [scope, open])
}

/** Native overlays can be reopened before the browser delivers the previous close event. */
export const useNativeOverlay = (scope: string) => {
  const [open, setOpen] = useState(false)
  useExclusiveScope(scope, open)
  const onBeforeToggle = (event: ToggleEvent<HTMLElement>) => setOpen(event.newState === 'open')
  return {
    open,
    onBeforeToggle,
  }
}

const keyLabels = {
  Enter: 'Enter',
  Space: 'Space',
  Backspace: 'Backspace',
  Delete: 'Delete',
  ContextMenu: 'Menu',
  '-': '−',
}

/** Use the primary binding in compact hints and show the alternatives in the overview. */
export const useShortcutLabels = () => {
  const format = useFormatForDisplay()
  const label = (shortcut: Shortcut) => format(shortcut.defaultHotkey, {keyLabels})
  const bindings = (shortcut: Shortcut) => {
    if (shortcut === shortcuts.compare) {
      return [`${digits[0]}–${digits.at(-1)}`]
    }
    if (shortcut === shortcuts.nudge || shortcut === shortcuts.nudgeFar) {
      return [format(shortcut.defaultHotkey, {keyLabels: {ArrowLeft: 'Arrows'}})]
    }
    return resolveHotkeys(shortcut.defaultHotkey).map(binding => format(binding, {keyLabels}))
  }
  return {
    label,
    bindings,
    format,
  }
}
