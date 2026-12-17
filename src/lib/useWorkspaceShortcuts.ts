import type {HotkeyCallback} from '@tanstack/react-hotkeys'

import {useHotkeys} from '@tanstack/react-hotkeys'
import {useEffect} from 'react'

import {fitViewToContent, fitViewToFrame, isLayerTransformable, redo, removeLayer, selectLayer, setFrame, undo, updateLayer} from './actions.ts'
import {routeDroppedFiles} from './drop.ts'
import {generate} from './generation.ts'
import {notifyError} from './notices.ts'
import {shortcuts} from './shortcuts.ts'
import {editorStore, projectStore} from './state.ts'
import {zoomBy} from './viewport.ts'

const selectedLayer = () => projectStore.state.layers.find(item => item.id === editorStore.state.selectedLayerId)
const canEditMask = () => {
  const layer = selectedLayer()
  return Boolean(layer && projectStore.state.layers[0]?.id !== layer.id)
}
const deleteSelection = () => {
  const layer = selectedLayer()
  if (layer) {
    removeLayer(layer.id)
    editorStore.set({tool: 'frame'})
  }
}
const deselect = () => {
  editorStore.set({tool: 'frame'})
  selectLayer(null)
}
const arrowSteps: Record<string, [x: number, y: number]> = {
  ArrowLeft: [-1, 0],
  ArrowRight: [1, 0],
  ArrowUp: [0, -1],
  ArrowDown: [0, 1],
}
const nudge: HotkeyCallback = (event, context) => {
  if (context.kind !== 'chord' || !context.parsedChord.key) {
    return
  }
  const state = editorStore.state
  const layer = selectedLayer()
  const [dx, dy] = arrowSteps[context.parsedChord.key]
  const step = (event.shiftKey ? 50 : 5) / state.view.scale
  const x = dx * step
  const y = dy * step
  if (state.tool === 'image' && layer && isLayerTransformable(layer)) {
    updateLayer(layer.id, {rect: {
      ...layer.rect,
      x: layer.rect.x + x,
      y: layer.rect.y + y,
    }}, {coalesceKey: `nudge:${layer.id}`})
  } else if (state.tool === 'mask' && layer && projectStore.state.layers[0]?.id !== layer.id) {
    updateLayer(layer.id, {
      offsetX: (layer.offsetX ?? 0) + x / layer.rect.width,
      offsetY: (layer.offsetY ?? 0) + y / layer.rect.height,
    }, {coalesceKey: `mask-nudge:${layer.id}`})
  } else if (projectStore.state.layers.length && state.frameEnabled) {
    // An empty canvas has nothing to frame, so the frame stays put. A switched-off frame is not moved either.
    setFrame({
      ...state.frame,
      x: state.frame.x + x,
      y: state.frame.y + y,
    })
  }
}
const handlePaste = (event: ClipboardEvent) => {
  const files = [...event.clipboardData?.files ?? []].filter(file => file.type.startsWith('image/'))
  if (!files.length) {
    return
  }
  event.preventDefault()
  const editor = document.activeElement?.closest('[data-drop-target="editor"]')
  routeDroppedFiles(files, editor ? 'editor' : 'canvas').catch(notifyError)
}
export const useWorkspaceShortcuts = () => {
  useHotkeys([
    // Monaco owns Generate in the prompt, including its command palette entry.
    {
      hotkey: shortcuts.generate,
      callback: () => void generate().catch(notifyError),
      options: {enabled: () => !document.activeElement?.closest('.monaco-editor')},
    },
    {
      hotkey: shortcuts.undo,
      callback: undo,
    },
    {
      hotkey: shortcuts.redo,
      callback: redo,
    },
    {
      hotkey: shortcuts.frameTool,
      callback: () => editorStore.set({tool: 'frame'}),
    },
    {
      hotkey: shortcuts.imageTool,
      callback: () => editorStore.set({tool: 'image'}),
    },
    {
      hotkey: shortcuts.maskTool,
      callback: () => editorStore.set({tool: 'mask'}),
      options: {enabled: canEditMask},
    },
    {
      hotkey: shortcuts.deselect,
      callback: deselect,
    },
    {
      hotkey: shortcuts.deleteLayer,
      callback: deleteSelection,
      options: {enabled: () => Boolean(selectedLayer())},
    },
    {
      hotkey: shortcuts.fitFrame,
      callback: fitViewToFrame,
    },
    {
      hotkey: shortcuts.fitContent,
      callback: fitViewToContent,
    },
    {
      hotkey: shortcuts.zoomIn,
      callback: () => zoomBy(1.25),
    },
    {
      hotkey: shortcuts.zoomOut,
      callback: () => zoomBy(0.8),
    },
    {
      hotkey: shortcuts.nudge,
      callback: nudge,
    },
    {
      hotkey: shortcuts.nudgeFar,
      callback: nudge,
    },
  ])
  useEffect(() => {
    addEventListener('paste', handlePaste)
    return () => removeEventListener('paste', handlePaste)
  }, [])
}
