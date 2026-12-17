import type {CanvasJob, Job} from '#src/lib/state.ts'
import type {ComponentType} from 'react'

import {afterEach, describe, expect, jest, mock, test} from 'bun:test'

import {findAppHotkeyConflicts} from '@tanstack/react-hotkeys'
import {act, cleanup, fireEvent, render} from '@testing-library/react'
import {createElement} from 'react'

import {setRatio} from '#src/lib/actions.ts'
import {persistenceStore} from '#src/lib/autosave.ts'
import {backdropPresets, backdropStore, defaultBackdrop} from '#src/lib/backdrop.ts'
import {closeCollectionDialog, collectionDialogStore, openCollectionDialog} from '#src/lib/collectionDialog.ts'
import {closeContextMenu, contextMenuStore, openCollectionMenu, openContextMenu} from '#src/lib/contextMenu.ts'
import {closeExportDialog, exportDialogStore, openExportDialog} from '#src/lib/exporting.ts'
import {getModel, models} from '#src/lib/models/index.ts'
import {shortcuts} from '#src/lib/shortcuts.ts'
import {createInitialEditorState, defaultGeneratedMask, editorStore, projectStore} from '#src/lib/state.ts'

import {createEvidence, createIngredient, createLayer, createRect, loadAsset, resetProject} from './lib/fixtures.ts'
import testSassModulesPlugin from './lib/sassModulesPlugin.ts'

// Monaco cannot run in happy-dom, so the editor is replaced with a plain textarea.
const TextareaEditor = ({value, onChange, placeholder}: {
  onChange?: (value: string) => void
  placeholder?: string
  value?: string
}) => createElement('textarea', {
  placeholder,
  value,
  onChange: (event: {currentTarget: {value: string}}) => onChange?.(event.currentTarget.value),
})
await Bun.plugin(testSassModulesPlugin)
await mock.module('monacozen', () => ({default: TextareaEditor}))
// happy-dom cannot decode images in a worker, so the tests name the transparent ones; the browser checks cover the real detection.
const transparentBlobs = new WeakSet<Blob>
const unsubscribe = () => {}
await mock.module('#src/lib/transparency/index.ts', () => ({
  detectTransparency: (blob: Blob) => Promise.resolve(transparentBlobs.has(blob)),
  peekTransparency: (blob: Blob) => transparentBlobs.has(blob),
  requestTransparency: () => {},
  subscribeTransparency: () => unsubscribe,
}))
// happy-dom claims to encode every image type, while browsers fall back to PNG for the ones they cannot encode.
const encodableMediaTypes = new Set(['image/jpeg', 'image/png', 'image/webp'])
HTMLCanvasElement.prototype.toDataURL = (type = 'image/png') => `data:${encodableMediaTypes.has(type) ? type : 'image/png'};base64,`
async function renderComponent(componentSegment: string) {
  const {default: Component} = await import(`#src/components/${componentSegment}/index.tsx`) as {default: ComponentType}
  let result: ReturnType<typeof render> | undefined
  // An async act also settles effects that finish after the first render, like status requests.
  await act(async () => {
    result = render(createElement(Component))
  })
  return result!
}
const revision = (id: string) => ({
  assetId: `out-${id}`,
  evidence: createEvidence(id),
})
/** a transform of collection item 1 */
const createTransformJob = (id: string, status: Job['status']): Job => ({
  id,
  controller: new AbortController,
  modelId: 'google/gemini-nano-banana-3',
  prompt: 'Extract the subject of this image in high quality on a neutral background',
  startedAt: Date.now(),
  status,
  target: 'collection',
  presetId: 'extract-subject',
  ratio: '16:9',
  sourceIngredientId: 'ingredient-1',
  ...status === 'failed' ? {error: 'Image API request failed (HTTP 402).'} : {},
})
/** a shot of a generation for the canvas, in a 3:1 frame */
const createShotJob = (id: string, status: Job['status'], modelId = 'google/gemini-nano-banana-3'): Job => ({
  id,
  controller: new AbortController,
  modelId,
  prompt: 'A witch\non a broom',
  startedAt: Date.now(),
  status,
  target: 'canvas',
  layerId: 'layer',
  rect: createRect(300, 100),
  ...status === 'failed' ? {error: 'Image API request failed (HTTP 402).'} : {},
})
const menuItems = (container: HTMLElement) => [...container.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')]
const getDialog = (container: HTMLElement) => container.querySelector<HTMLDialogElement>('[data-testid="collection-dialog"]')!
afterEach(() => {
  cleanup()
  localStorage.clear()
  jest.useRealTimers()
  act(() => {
    resetProject()
    editorStore.set(createInitialEditorState())
    backdropStore.set({backdrop: defaultBackdrop})
    closeContextMenu()
    closeCollectionDialog()
    closeExportDialog()
  })
})
describe('App', () => {
  test('shortcuts that can be active together do not collide on any platform', () => {
    // The canvas and workspace are active together; collection details are exclusive.
    const active = Object.values(shortcuts).map(shortcut => [shortcut.id, {
      hotkey: shortcut.hotkey,
      scope: shortcut.scope === 'canvas' ? 'workspace' : shortcut.scope,
    }] as const)
    expect(findAppHotkeyConflicts(Object.fromEntries(active))).toEqual([])
  })
  test('renders the frame, the generate button and the layers panel', async () => {
    const {container} = await renderComponent('App')
    expect(container.querySelector('[data-testid="frame"]')?.textContent).toBe('')
    expect(container.querySelector('[data-testid="generate"]')?.textContent).toContain('Generate')
    expect(container.querySelector('[data-testid="layers-panel"]')).not.toBeNull()
  })
  test('shortcuts respect hydration, editing, exact modifiers, composition and already handled events', async () => {
    const {container} = await renderComponent('App')
    const canvas = container.querySelector('[data-viewport]')!
    const input = container.querySelector('textarea')!
    const image = {
      key: 'i',
      code: 'KeyI',
    }
    act(() => persistenceStore.set({hydrated: false}))
    expect(fireEvent.keyDown(canvas, image)).toBe(true)
    act(() => persistenceStore.set({hydrated: true}))
    expect(fireEvent.keyDown(input, image)).toBe(true)
    expect(fireEvent.keyDown(input, {
      key: '?',
      shiftKey: true,
    })).toBe(true)
    expect(fireEvent.keyDown(input, {
      key: 'z',
      ctrlKey: true,
    })).toBe(true)
    expect(fireEvent.keyDown(canvas, {
      ...image,
      isComposing: true,
    })).toBe(true)
    expect(fireEvent.keyDown(canvas, {
      ...image,
      shiftKey: true,
    })).toBe(true)
    canvas.addEventListener('keydown', event => event.preventDefault(), {once: true})
    fireEvent.keyDown(canvas, image)
    expect(editorStore.state.tool).toBe('frame')
    expect(fireEvent.keyDown(canvas, image)).toBe(false)
    expect(editorStore.state.tool).toBe('image')
    expect(fireEvent.keyDown(canvas, {
      key: 'v',
      code: 'KeyV',
      ctrlKey: true,
      altKey: true,
    })).toBe(true)
    expect(editorStore.state.tool).toBe('image')
  })
  test('the collection and export scopes suspend canvas and workspace actions until closed', async () => {
    const {container} = await renderComponent('App')
    const canvas = container.querySelector('[data-viewport]')!
    act(() => resetProject({layers: [createLayer('base'), createLayer('selected')]}))
    act(() => editorStore.set({selectedLayerId: 'selected'}))
    fireEvent.keyDown(canvas, {key: 'm'})
    expect(editorStore.state.tool).toBe('mask')
    act(() => openCollectionDialog(0))
    const dialog = getDialog(container)
    fireEvent.keyDown(dialog, {key: 'Delete'})
    fireEvent.keyDown(dialog, {key: 'ArrowRight'})
    fireEvent.keyDown(dialog, {key: 'v'})
    expect(editorStore.state.tool).toBe('mask')
    expect(projectStore.state.layers).toHaveLength(2)
    expect(projectStore.state.layers[1].offsetX).toBeUndefined()
    act(() => closeCollectionDialog())
    act(() => openExportDialog())
    fireEvent.keyDown(container.querySelector('[data-testid="export-dialog"]')!, {key: 'Backspace'})
    expect(projectStore.state.layers).toHaveLength(2)
    act(() => closeExportDialog())
    fireEvent.keyDown(canvas, {key: 'ArrowRight'})
    expect(projectStore.state.layers[1].offsetX).toBeCloseTo(5 / editorStore.state.view.scale / 100)
    fireEvent.keyDown(canvas, {key: 'Backspace'})
    expect(projectStore.state.layers).toHaveLength(1)
    expect(editorStore.state.tool).toBe('frame')
  })
})
describe('PromptPanel', () => {
  test('lists all models', async () => {
    const {container} = await renderComponent('PromptPanel')
    const options = [...container.querySelectorAll('[data-testid="model-select"] option')].map(option => option.getAttribute('value'))
    expect(new Set(options)).toEqual(new Set(models.map(model => model.id)))
  })
  test('switching the model keeps the frame ratio supported', async () => {
    const {container} = await renderComponent('PromptPanel')
    act(() => setRatio('1:8'))
    fireEvent.change(container.querySelector('[data-testid="model-select"]')!, {target: {value: 'x-ai/grok-imagine-image-2.0'}})
    expect(editorStore.state.modelId).toBe('x-ai/grok-imagine-image-2.0')
    expect(getModel(editorStore.state.modelId).supportsRatio(editorStore.state.ratio)).toBe(true)
  })
  test('stale model preferences fall back independently without changing the saved tiers of another model', async () => {
    const nano = 'google/gemini-nano-banana-3'
    const grok = 'x-ai/grok-imagine-image-2.0'
    localStorage.setItem(`artboarding:resolution:${nano}`, '1K')
    localStorage.setItem(`artboarding:resolution:${grok}`, '4K')
    localStorage.setItem(`artboarding:quality:${grok}`, 'low')
    editorStore.set(createInitialEditorState())
    const {getByLabelText} = await renderComponent('PromptPanel')
    const change = (label: string, value: string) => fireEvent.change(getByLabelText(label, {selector: 'select'}), {target: {value}})
    expect(editorStore.state.resolution).toBe('1K')
    change('Image model', grok)
    expect(editorStore.state.resolution).toBe('2K')
    expect(editorStore.state.quality).toBe('low')
    change('Resolution', '1K')
    change('Quality', 'medium')
    expect(localStorage.getItem(`artboarding:resolution:${grok}`)).toBe('1K')
    expect(localStorage.getItem(`artboarding:quality:${grok}`)).toBe('medium')
    change('Image model', nano)
    expect(editorStore.state.resolution).toBe('1K')
    expect(editorStore.state.quality).toBe('')
  })
  test('the background dropdown offers the catalog’s modes, starts at opaque and follows its model', async () => {
    const nano = 'google/gemini-nano-banana-3'
    const grok = 'x-ai/grok-imagine-image-2.0'
    const {getByLabelText, queryByLabelText} = await renderComponent('PromptPanel')
    const select = () => getByLabelText('Background', {selector: 'select'}) as HTMLSelectElement
    expect([...select().options].map(option => option.value)).toEqual(['auto', 'transparent', 'opaque'])
    expect(select().value).toBe('opaque')
    expect(editorStore.state.background).toBe('opaque')
    expect(select().title).toContain('PNG with an alpha channel')
    fireEvent.change(select(), {target: {value: 'transparent'}})
    expect(editorStore.state.background).toBe('transparent')
    expect(localStorage.getItem(`artboarding:background:${nano}`)).toBe('transparent')
    // Grok Imagine lists no background, so the control disappears and nothing is sent.
    fireEvent.change(getByLabelText('Image model', {selector: 'select'}), {target: {value: grok}})
    expect(queryByLabelText('Background', {selector: 'select'})).toBeNull()
    expect(editorStore.state.background).toBe('')
    fireEvent.change(getByLabelText('Image model', {selector: 'select'}), {target: {value: nano}})
    expect(select().value).toBe('transparent')
  })
  test('the frame toggle reflects its state after each click', async () => {
    const {container} = await renderComponent('PromptPanel')
    const toggle = container.querySelector<HTMLButtonElement>('[data-testid="frame-toggle"]')!
    expect(toggle.getAttribute('aria-pressed')).toBe('true')
    act(() => toggle.click())
    expect(editorStore.state.frameEnabled).toBe(false)
    expect(toggle.getAttribute('aria-pressed')).toBe('false')
    act(() => toggle.click())
    expect(editorStore.state.frameEnabled).toBe(true)
  })
  test('the shots dropdown offers 1 to 8 images per generation', async () => {
    const {container} = await renderComponent('PromptPanel')
    const select = container.querySelector<HTMLSelectElement>('[data-testid="shots-select"]')!
    expect([...select.options].map(option => [option.value, option.textContent])).toEqual([1, 2, 3, 4, 5, 6, 7, 8].map(count => [String(count), `${count}×`]))
    expect(select.value).toBe('1')
    fireEvent.change(select, {target: {value: '6'}})
    expect(editorStore.state.shots).toBe(6)
    expect(select.value).toBe('6')
  })
})
describe('Ingredients', () => {
  test('the collection starts with a live frame view at position 0', async () => {
    const empty = await renderComponent('Ingredients')
    const frameView = empty.container.querySelector<HTMLElement>('[data-index="0"]')!
    expect(frameView.dataset.testid).toBe('frame-view')
    expect(frameView.querySelector('canvas')).not.toBeNull()
    expect(empty.container.querySelectorAll('[data-testid="ingredient"]')).toHaveLength(0)
    expect(empty.container.textContent).toContain('collection')
  })
  test('shows numbered, draggable thumbnails without names', async () => {
    act(() => resetProject({ingredients: [3, 1, 2].map(index => createIngredient(index))}))
    const {container} = await renderComponent('Ingredients')
    const tiles = [...container.querySelectorAll<HTMLElement>('[data-testid="ingredient"]')]
    expect(tiles.map(tile => tile.dataset.index ?? '').toSorted((a, b) => a.localeCompare(b))).toEqual(['1', '2', '3'])
    expect(tiles.every(tile => tile.getAttribute('draggable') === 'true')).toBe(true)
    expect(tiles.every(tile => tile.querySelector('img')?.getAttribute('src') === 'data:image/webp;base64,AAAA')).toBe(true)
    // Names only appear in the tooltips.
    const visibleText = [...container.querySelectorAll('[data-index] > button')].map(button => button.textContent).join('')
    expect(visibleText).not.toContain('Image 1')
  })
  test('tiles use rich tooltips instead of title attributes', async () => {
    act(() => resetProject({ingredients: [createIngredient(1, {name: 'Witch'})]}))
    const {container} = await renderComponent('Ingredients')
    for (const tile of container.querySelectorAll<HTMLElement>('[data-index]')) {
      const button = tile.querySelector('button')!
      expect(button.hasAttribute('title')).toBe(false)
      const tooltip = tile.querySelector(`#${CSS.escape(button.getAttribute('interestfor')!)}`)!
      expect(tooltip.getAttribute('popover')).toBe('hint')
      expect(tooltip.getAttribute('role')).toBe('tooltip')
    }
    expect(container.querySelector('[data-testid="ingredient"] [role="tooltip"]')?.textContent).toContain('Witch')
  })
  test('running and failed transforms stand in the collection, not on the canvas', async () => {
    act(() => resetProject({ingredients: [createIngredient(1, {name: 'Witch'})]}))
    act(() => editorStore.set({jobs: [createTransformJob('running', 'running'), createTransformJob('failed', 'failed')]}))
    const {container} = await renderComponent('Ingredients')
    const tiles = [...container.querySelectorAll<HTMLElement>('[data-testid="transform-job"]')]
    expect(tiles.map(tile => tile.dataset.status)).toEqual(['running', 'failed'])
    expect(tiles[0].getAttribute('aria-label')).toStartWith('Extract subject of ![1] · Nano Banana 3')
    expect(tiles[0].querySelector('[aria-label="Retry"]')).toBeNull()
    expect(tiles[1].getAttribute('aria-label')).toBe('Extract subject of ![1] failed: Image API request failed (HTTP 402).')
    expect(tiles[1].querySelector('[aria-label="Retry"]')).not.toBeNull()
    // They are no collection items: no number, no reference, no menu.
    expect(container.querySelectorAll('[data-testid="ingredient"]')).toHaveLength(1)
    act(() => tiles[0].querySelector<HTMLButtonElement>('[aria-label="Cancel transform"]')!.click())
    expect(editorStore.state.jobs.map(item => item.id)).toEqual(['failed'])
    act(() => container.querySelector<HTMLButtonElement>('[aria-label="Dismiss"]')!.click())
    expect(editorStore.state.jobs).toEqual([])
    expect(container.querySelector('[data-testid="transform-job"]')).toBeNull()
  })
  test('requested images stand in the collection as ghosts with the logo of their model until they arrive', async () => {
    act(() => editorStore.set({jobs: [createShotJob('nano', 'running'), createTransformJob('transform', 'running'), createShotJob('grok', 'running', 'x-ai/grok-imagine-image-2.0'), createShotJob('failed', 'failed')]}))
    const {container} = await renderComponent('Ingredients')
    // They stand in the order they were requested, transforms included; failed shots report on the canvas instead.
    expect([...container.querySelectorAll<HTMLElement>('[data-testid="generation-job"], [data-testid="transform-job"]')].map(tile => tile.dataset.testid)).toEqual(['generation-job', 'transform-job', 'generation-job'])
    const ghosts = [...container.querySelectorAll<HTMLElement>('[data-testid="generation-job"]')]
    expect(ghosts.map(ghost => ghost.getAttribute('aria-label'))).toEqual(['Generating with Nano Banana 3 · 0 s', 'Generating with Grok Imagine 2.0 · 0 s'])
    // Shaped like the frame, as far as thumbnails go.
    expect(ghosts[0].style.aspectRatio).toBe('2 / 1')
    expect(ghosts[0].title).toBe('A witch\nNano Banana 3')
    expect(ghosts.every(ghost => ghost.querySelector<HTMLElement>('[data-testid="generation-job-logo"] > span')?.style.getPropertyValue('--icon').startsWith('url("'))).toBe(true)
    expect(container.textContent).not.toContain('Drop, paste or choose images')
    act(() => ghosts[1].querySelector<HTMLButtonElement>('[aria-label="Cancel shot"]')!.click())
    expect(editorStore.state.jobs.map(job => job.id)).toEqual(['nano', 'transform', 'failed'])
    expect(container.querySelectorAll('[data-testid="generation-job"]')).toHaveLength(1)
  })
  test('hovering a tile marks it for the prompt, the layers and the canvas', async () => {
    act(() => resetProject({ingredients: [createIngredient(4)]}))
    const {container} = await renderComponent('Ingredients')
    const tile = container.querySelector('[data-testid="ingredient"]')!
    fireEvent.pointerEnter(tile)
    expect(editorStore.state.hoveredCollectionIndex).toBe(4)
    fireEvent.pointerLeave(tile)
    expect(editorStore.state.hoveredCollectionIndex).toBeNull()
    fireEvent.pointerEnter(container.querySelector('[data-testid="frame-view"]')!)
    expect(editorStore.state.hoveredCollectionIndex).toBe(0)
    // Removing a hovered tile clears the highlight.
    cleanup()
    expect(editorStore.state.hoveredCollectionIndex).toBeNull()
  })
})
describe('collection context menu', () => {
  test('offers transforms, Export… and Delete for items and Export… for the frame view', async () => {
    act(() => resetProject({ingredients: [createIngredient(1)]}))
    const {container} = await renderComponent('Ingredients')
    const menu = await renderComponent('ContextMenu')
    const labels = () => menuItems(menu.container).map(item => item.textContent)
    fireEvent.contextMenu(container.querySelector('[data-testid="ingredient"]')!, {
      clientX: 20,
      clientY: 20,
    })
    expect(contextMenuStore.state.collectionIndex).toBe(1)
    expect(labels()).toEqual(['Extract subject', 'Export…', 'Delete'])
    const transform = menu.container.querySelector<HTMLButtonElement>('[role="group"][aria-label="Transform"] [data-preset="extract-subject"]')!
    expect(transform.title).toStartWith('Extract the subject of this image in high quality on a neutral background\n')
    expect(transform.title).toContain(getModel(editorStore.state.modelId).title)
    expect(transform.title).toContain(editorStore.state.ratio)
    // Without the image’s pixels there is nothing to transform or export.
    expect(transform.disabled).toBe(true)
    expect(menuItems(menu.container).find(item => item.textContent === 'Export…')!.disabled).toBe(true)
    act(() => closeContextMenu())
    fireEvent.contextMenu(container.querySelector('[data-testid="frame-view"]')!)
    expect(contextMenuStore.state.collectionIndex).toBe(0)
    expect(labels()).toEqual(['Export…'])
    expect(menuItems(menu.container)[0].disabled).toBe(true)
  })
  test('rotation and flip dropdowns reflect the entry', async () => {
    act(() => resetProject({ingredients: [createIngredient(1, {
      assetId: 'asset-turned',
      sourceAssetId: 'asset-1',
      rotation: 270,
      flip: 'vertical',
    })]}))
    const menu = await renderComponent('ContextMenu')
    act(() => openCollectionMenu(10, 10, 1))
    const rotation = menu.container.querySelector<HTMLSelectElement>('[data-testid="collection-rotation"]')!
    const flip = menu.container.querySelector<HTMLSelectElement>('[data-testid="collection-flip"]')!
    expect(rotation.closest('label')?.textContent).toStartWith('Rotation')
    expect(flip.closest('label')?.textContent).toStartWith('Flip')
    expect([...rotation.options].map(option => option.textContent)).toEqual(['0°', '90° clockwise', '90° counterclockwise', '180°'])
    expect([...flip.options].map(option => option.textContent)).toEqual(['None', 'Horizontal', 'Vertical'])
    expect(rotation.value).toBe('270')
    expect(flip.value).toBe('vertical')
    // Without the original pixels there is nothing to transform.
    expect(rotation.disabled).toBe(true)
    expect(flip.disabled).toBe(true)
    act(() => openCollectionMenu(10, 10, 0))
    expect(menu.container.querySelector('select')).toBeNull()
  })
  test('Delete removes an item without renumbering', async () => {
    act(() => resetProject({
      ingredients: [createIngredient(1), createIngredient(2)],
      nextIngredientIndex: 3,
    }))
    const menu = await renderComponent('ContextMenu')
    act(() => openCollectionMenu(10, 10, 1))
    act(() => menuItems(menu.container).find(item => item.textContent === 'Delete')!.click())
    await act(() => Promise.resolve())
    expect(projectStore.state.ingredients.map(item => item.index)).toEqual([2])
    expect(projectStore.state.nextIngredientIndex).toBe(3)
  })
})
describe('JobOverlay', () => {
  test('the shots of one layer share one overlay that sums them up and cancels or dismisses them together', async () => {
    const shot = (id: string, status: Job['status']): Job => ({
      id,
      controller: new AbortController,
      modelId: 'google/gemini-nano-banana-3',
      prompt: 'A witch',
      startedAt: Date.now(),
      status,
      target: 'canvas',
      layerId: 'layer',
      rect: createRect(100, 100),
      ...status === 'failed' ? {error: 'Image API request failed (HTTP 402).'} : {},
    })
    const jobs = [shot('a', 'running'), shot('b', 'running'), shot('c', 'running'), shot('d', 'failed'), shot('e', 'failed')]
    act(() => editorStore.set({jobs}))
    const {default: JobOverlay} = await import('#src/components/JobOverlay/index.tsx')
    const {container} = render(createElement(JobOverlay, {
      jobs: jobs as Array<CanvasJob>,
      rect: createRect(100, 100),
    }))
    expect(container.querySelectorAll('[data-testid="job-overlay"]')).toHaveLength(1)
    expect(container.textContent).toContain('3 shots · Nano Banana 3 · 0 s')
    expect(container.textContent).toContain('2 shots failed: Image API request failed (HTTP 402).')
    act(() => container.querySelector<HTMLButtonElement>('[title="Cancel 3 generations"]')!.click())
    expect(jobs.slice(0, 3).every(job => job.controller.signal.aborted)).toBe(true)
    expect(editorStore.state.jobs.map(job => job.id)).toEqual(['d', 'e'])
    act(() => container.querySelector<HTMLButtonElement>('[title="Dismiss"]')!.click())
    expect(editorStore.state.jobs).toEqual([])
  })
})
describe('collection dialog', () => {
  test('clicking a tile shows its details with the very menu of its context menu and leaves the prompt alone', async () => {
    act(() => {
      resetProject({ingredients: [createIngredient(1, {name: 'Witch'})]})
      editorStore.set({prompt: 'Keep me'})
    })
    const {container} = await renderComponent('Ingredients')
    const details = await renderComponent('CollectionDialog')
    const menu = await renderComponent('ContextMenu')
    const tile = container.querySelector<HTMLElement>('[data-testid="ingredient"]')!
    expect(tile.querySelector('button')?.getAttribute('aria-haspopup')).toBe('dialog')
    act(() => tile.querySelector('button')!.click())
    expect(collectionDialogStore.state.index).toBe(1)
    expect(editorStore.state.prompt).toBe('Keep me')
    const dialog = getDialog(details.container)
    expect(dialog.open).toBe(true)
    expect(dialog.querySelector('[data-testid="collection-dialog-image"]')?.getAttribute('src')).toBe('data:image/webp;base64,AAAA')
    expect(dialog.querySelector('h2')?.textContent).toBe('1Witch')
    // An import has no request capture.
    expect(dialog.querySelector('[data-testid="collection-dialog-prompt"]')).toBeNull()
    const dialogMenu = dialog.querySelector<HTMLElement>('[role="menu"]')!
    expect(menuItems(dialogMenu).map(item => item.textContent)).toEqual(['Extract subject', 'Export…', 'Delete'])
    act(() => closeCollectionDialog())
    expect(dialog.open).toBe(false)
    expect(dialog.textContent).toBe('')
    fireEvent.contextMenu(tile)
    expect(menu.container.querySelector('[role="menu"]')!.innerHTML).toBe(dialogMenu.innerHTML)
  })
  test('a generation shows its prompt, inputs and inference details without a canvas layer', async () => {
    act(() => resetProject({
      ingredients: [createIngredient(1, {
        assetId: 'out-a',
        kind: 'generated',
        name: 'A witch on a broom',
        evidence: createEvidence('a', {
          prompt: 'A witch on a broom',
          compiledPrompt: 'A witch [image 2] on a broom',
          canvasAssetId: 'canvas-a',
          referenceAssetIds: ['reference-a'],
          resolution: '2K',
          quality: 'high',
          background: 'transparent',
          cost: 0.025,
        }),
      })],
    }))
    const {container} = await renderComponent('CollectionDialog')
    act(() => openCollectionDialog(1))
    const dialog = getDialog(container)
    expect(dialog.querySelector('[data-testid="collection-dialog-prompt"]')?.textContent).toBe('A witch on a broom')
    expect(dialog.querySelector('details')?.textContent).toBe('Sent to the modelA witch [image 2] on a broom')
    const inference = Object.fromEntries([...dialog.querySelectorAll('[data-testid="collection-dialog-inference"] dt')].map(term => [term.textContent, term.nextElementSibling?.textContent]))
    expect(inference).toMatchObject({
      Model: 'Nano Banana 3',
      Ratio: '1:1',
      Resolution: '2K',
      Quality: 'high',
      Background: 'transparent',
      Cost: '$ 0.0250',
    })
    // The captured canvas comes first, like in the prompt the model received.
    expect([...dialog.querySelectorAll('figcaption')].map(caption => caption.parentElement!.title)).toEqual(['image 1: the canvas inside the frame, ![0]', 'image 2: a collection image'])
  })
  test('holding input numbers previews the captured images without leaving the generation', async () => {
    const result = await loadAsset('out-preview')
    const canvas = await loadAsset('canvas-preview', 120, 60)
    const reference = await loadAsset('reference-preview', 60, 120)
    act(() => resetProject({
      ingredients: [createIngredient(7, {
        assetId: result.id,
        kind: 'generated',
        evidence: createEvidence('preview', {
          canvasAssetId: canvas.id,
          referenceAssetIds: [reference.id, 'missing-input'],
        }),
      })],
    }))
    const {container} = await renderComponent('CollectionDialog')
    act(() => openCollectionDialog(7))
    const dialog = getDialog(container)
    const image = () => dialog.querySelector<HTMLImageElement>('[data-testid="collection-dialog-image"]')!
    const first = {
      code: 'Digit1',
      key: '1',
    }
    const second = {
      code: 'Numpad2',
      key: 'ArrowDown',
    }
    fireEvent.keyDown(dialog, {
      ...first,
      ctrlKey: true,
    })
    expect(image().src).toBe(result.url)
    fireEvent.keyUp(dialog, first)
    fireEvent.keyDown(dialog.querySelector('select')!, first)
    expect(image().src).toBe(result.url)
    fireEvent.keyUp(dialog, first)
    expect(fireEvent.keyDown(dialog, {key: '3'})).toBe(true)
    fireEvent.keyUp(dialog, {key: '3'})
    expect(image().src).toBe(result.url)
    fireEvent.keyDown(dialog, first)
    expect(image().src).toBe(canvas.url)
    expect(image().parentElement!.style.getPropertyValue('--aspect')).toBe('2')
    fireEvent.keyDown(dialog, second)
    fireEvent.keyDown(dialog, {
      ...first,
      repeat: true,
    })
    expect(image().src).toBe(reference.url)
    expect(dialog.querySelector('[aria-current="true"] figcaption')?.textContent).toBe('2')
    expect(collectionDialogStore.state.index).toBe(7)
    fireEvent.keyUp(dialog, second)
    expect(image().src).toBe(canvas.url)
    fireEvent.keyUp(dialog, {
      ...first,
      shiftKey: true,
    })
    expect(image().src).toBe(result.url)
    fireEvent.keyDown(dialog, first)
    act(() => {
      dispatchEvent(new Event('blur'))
    })
    expect(image().src).toBe(result.url)
    fireEvent.keyDown(dialog, first)
    act(() => closeCollectionDialog())
    act(() => openCollectionDialog(7))
    fireEvent.keyDown(dialog, {
      ...first,
      repeat: true,
    })
    expect(image().src).toBe(result.url)
    fireEvent.keyUp(dialog, first)
    // On AZERTY the logical key held for the first input is “&”.
    const symbol = {
      code: 'Digit1',
      key: '&',
    }
    fireEvent.keyDown(dialog, symbol)
    expect(image().src).toBe(canvas.url)
    fireEvent.keyUp(dialog, symbol)
    expect(image().src).toBe(result.url)
    // A second “1” is the same logical key, not another press above “2” on the stack.
    const same = {
      code: 'Numpad1',
      key: '1',
    }
    fireEvent.keyDown(dialog, first)
    fireEvent.keyDown(dialog, {key: '2'})
    fireEvent.keyDown(dialog, same)
    expect(image().src).toBe(reference.url)
    fireEvent.keyUp(dialog, first)
    expect(image().src).toBe(reference.url)
    fireEvent.keyUp(dialog, {key: '2'})
    expect(image().src).toBe(canvas.url)
    fireEvent.keyUp(dialog, same)
    expect(image().src).toBe(result.url)
    fireEvent.keyDown(dialog, {
      code: 'Numpad8',
      key: 'ArrowUp',
    })
    expect(collectionDialogStore.state.index).toBe(0)
  })
  test('a transparent image offers backdrops, which the picture keeps showing and the browser remembers', async () => {
    const transparent = await loadAsset('asset-transparent')
    transparentBlobs.add(transparent.blob)
    await loadAsset('asset-opaque')
    act(() => resetProject({
      ingredients: [createIngredient(1, {assetId: 'asset-transparent'}), createIngredient(2, {assetId: 'asset-opaque'})],
    }))
    const {container} = await renderComponent('CollectionDialog')
    act(() => openCollectionDialog(1))
    const dialog = getDialog(container)
    const picker = () => dialog.querySelector<HTMLElement>('[data-testid="backdrop-picker"]')
    const backdrop = () => dialog.querySelector<HTMLElement>('[data-testid="collection-dialog-picture"]')!.style.getPropertyValue('--backdrop')
    const swatch = (title: string) => picker()!.querySelector<HTMLButtonElement>(`button[title="${title}"]`)!
    const pressed = () => [...picker()!.querySelectorAll('[aria-pressed="true"]')].map(button => button.getAttribute('title'))
    const custom = () => picker()!.querySelector<HTMLInputElement>('input[type="color"]')!
    expect(picker()?.getAttribute('aria-labelledby')).toBe(picker()!.querySelector('span')!.id)
    expect([...picker()!.querySelectorAll('button')].map(button => button.title)).toEqual(backdropPresets.map(preset => preset.title))
    // The checkerboard comes first, as before there was a choice.
    expect(pressed()).toEqual(['Checkerboard'])
    expect(backdrop()).toBe('')
    expect(custom().dataset.active).toBe('false')
    fireEvent.click(swatch('White'))
    expect(pressed()).toEqual(['White'])
    expect(backdrop()).toBe('#ffffff')
    expect(custom().value).toBe('#ffffff')
    expect(localStorage.getItem('artboarding:backdrop')).toBe('#ffffff')
    fireEvent.change(custom(), {target: {value: '#C0FFEE'}})
    expect(pressed()).toEqual([])
    expect(custom().dataset.active).toBe('true')
    expect(backdrop()).toBe('#c0ffee')
    expect(localStorage.getItem('artboarding:backdrop')).toBe('#c0ffee')
    // An opaque image offers none, but its picture stays on the chosen backdrop.
    act(() => openCollectionDialog(2))
    expect(picker()).toBeNull()
    expect(backdrop()).toBe('#c0ffee')
    act(() => openCollectionDialog(1))
    fireEvent.click(swatch('Checkerboard'))
    expect(backdrop()).toBe('')
    expect(localStorage.getItem('artboarding:backdrop')).toBe('checkerboard')
  })
  test('the frame view shows a large live view and offers Export…', async () => {
    const {container} = await renderComponent('CollectionDialog')
    act(() => openCollectionDialog(0))
    const dialog = getDialog(container)
    expect(dialog.open).toBe(true)
    expect(dialog.querySelector('canvas[data-testid="collection-dialog-image"]')).not.toBeNull()
    const items = menuItems(dialog)
    expect(items.map(item => item.textContent)).toEqual(['Export…'])
    expect(items[0].disabled).toBe(true)
  })
  test('arrow keys go through the tiles: left and right step, up jumps to the frame view and down to the last item', async () => {
    // A loaded image enables the whole menu of the item.
    await loadAsset('asset-arrow-keys')
    act(() => resetProject({
      ingredients: [createIngredient(2), createIngredient(5), createIngredient(9, {assetId: 'asset-arrow-keys'})],
      nextIngredientIndex: 10,
    }))
    const {container} = await renderComponent('CollectionDialog')
    const dialog = getDialog(container)
    const press = (key: string, target: Element = dialog, init: KeyboardEventInit = {}) => act(() => {
      target.dispatchEvent(new KeyboardEvent('keydown', {
        key,
        bubbles: true,
        cancelable: true,
        ...init,
      }))
    })
    act(() => openCollectionDialog(5))
    press('ArrowRight')
    expect(collectionDialogStore.state.index).toBe(9)
    press('ArrowRight')
    expect(collectionDialogStore.state.index).toBe(0)
    expect(dialog.querySelector('canvas[data-testid="collection-dialog-image"]')).not.toBeNull()
    press('ArrowLeft')
    expect(collectionDialogStore.state.index).toBe(9)
    press('ArrowUp')
    expect(collectionDialogStore.state.index).toBe(0)
    press('ArrowDown')
    expect(collectionDialogStore.state.index).toBe(9)
    press('ArrowLeft', dialog, {shiftKey: true})
    expect(collectionDialogStore.state.index).toBe(9)
    // Dropdowns keep their arrow keys, and so does the menu for moving between its items.
    press('ArrowLeft', dialog.querySelector('select')!)
    expect(collectionDialogStore.state.index).toBe(9)
    const item = menuItems(dialog)[0]
    act(() => item.focus())
    press('ArrowDown', item)
    expect(collectionDialogStore.state.index).toBe(9)
    expect(document.activeElement).toBe(menuItems(dialog)[1])
    press('ArrowLeft', item)
    expect(collectionDialogStore.state.index).toBe(5)
  })
  test('the revision count of a layer opens its revisions, and the arrow keys stay among them', async () => {
    const layers = [createLayer('base'), createLayer('gen', {
      assetId: 'out-b',
      kind: 'generated',
      name: 'Cat',
      evidence: createEvidence('b'),
      revision: 1,
      revisions: [revision('a'), revision('b'), revision('c'), revision('d')],
    })]
    act(() => {
      // The collection item of revision c was deleted.
      resetProject({
        layers,
        ingredients: [createIngredient(1), createIngredient(2, {
          assetId: 'out-a',
          kind: 'generated',
        }), createIngredient(4, {
          assetId: 'out-b',
          kind: 'generated',
        }), createIngredient(5), createIngredient(6, {
          assetId: 'out-d',
          kind: 'generated',
        })],
      })
      editorStore.set({layersPanelOpen: true})
    })
    const panel = await renderComponent('LayersPanel')
    const details = await renderComponent('CollectionDialog')
    const dialog = getDialog(details.container)
    const press = (key: string) => act(() => {
      dialog.dispatchEvent(new KeyboardEvent('keydown', {
        key,
        bubbles: true,
        cancelable: true,
      }))
    })
    const position = () => dialog.querySelector('[data-testid="collection-dialog-revision"]')?.textContent
    const count = panel.container.querySelector<HTMLButtonElement>('[data-testid="revision-count"]')!
    expect(count.textContent).toBe('2/4')
    act(() => count.click())
    // The shown revision opens first.
    expect(collectionDialogStore.state).toEqual({
      index: 4,
      layerId: 'gen',
    })
    expect(dialog.open).toBe(true)
    expect(position()).toBe('Revision 2/4 of the layer “Cat” · shown. The arrow keys only go through its revisions.')
    press('ArrowRight')
    expect(collectionDialogStore.state.index).toBe(6)
    expect(position()).toBe('Revision 4/4 of the layer “Cat”. The arrow keys only go through its revisions.')
    press('ArrowRight')
    expect(collectionDialogStore.state.index).toBe(2)
    press('ArrowLeft')
    expect(collectionDialogStore.state.index).toBe(6)
    press('ArrowUp')
    expect(collectionDialogStore.state.index).toBe(2)
    press('ArrowDown')
    expect(collectionDialogStore.state.index).toBe(6)
    // Opened from the collection, the dialog goes through all of it again.
    act(() => openCollectionDialog(4))
    expect(position()).toBeUndefined()
    press('ArrowRight')
    expect(collectionDialogStore.state.index).toBe(5)
    press('ArrowUp')
    expect(collectionDialogStore.state.index).toBe(0)
    act(() => closeCollectionDialog())
    expect(collectionDialogStore.state).toEqual({
      index: null,
      layerId: null,
    })
    // Without any of their collection items, there is nothing to show.
    act(() => resetProject({layers}))
    expect(count.disabled).toBe(true)
  })
  test('actions close the dialog, and so does a removed entry', async () => {
    act(() => resetProject({
      ingredients: [createIngredient(1), createIngredient(2)],
      nextIngredientIndex: 3,
    }))
    const {container} = await renderComponent('CollectionDialog')
    act(() => openCollectionDialog(1))
    act(() => menuItems(getDialog(container)).find(item => item.textContent === 'Delete')!.click())
    await act(() => Promise.resolve())
    expect(projectStore.state.ingredients.map(item => item.index)).toEqual([2])
    expect(collectionDialogStore.state.index).toBeNull()
    expect(getDialog(container).open).toBe(false)
    act(() => openCollectionDialog(2))
    expect(getDialog(container).open).toBe(true)
    act(() => resetProject())
    expect(collectionDialogStore.state.index).toBeNull()
    expect(getDialog(container).open).toBe(false)
    act(() => openCollectionDialog(0))
    act(() => container.querySelector<HTMLButtonElement>('[aria-label="Close details"]')!.click())
    expect(collectionDialogStore.state.index).toBeNull()
  })
})
describe('LayersPanel', () => {
  test('shows image controls for the selected layer and mask sliders only while editing its mask', async () => {
    const rect = createRect(10, 10)
    act(() => {
      resetProject({layers: [createLayer('a', {
        name: 'background',
        rect,
      }), createLayer('b', {
        kind: 'generated',
        name: 'edit',
        rect,
        ...defaultGeneratedMask,
      })]})
      editorStore.set({
        selectedLayerId: 'b',
        layersPanelOpen: true,
      })
    })
    const {container} = await renderComponent('LayersPanel')
    expect(container.querySelectorAll('[data-testid="layer-row"]')).toHaveLength(2)
    const adjustmentSliders = () => [...container.querySelectorAll<HTMLInputElement>('input[type="range"][data-adjustment]')].map(input => input.dataset.adjustment)
    expect(adjustmentSliders()).toEqual(['brightness', 'contrast', 'gamma', 'saturation', 'vibrance', 'temperature'])
    // Besides the adjustments, only the opacity slider belongs to the image.
    expect([...container.querySelectorAll<HTMLInputElement>('input[type="range"]:not([data-adjustment])')].map(input => input.dataset.testid)).toEqual(['opacity'])
    fireEvent.change(container.querySelector('[data-testid="opacity"]')!, {target: {value: '35'}})
    expect(projectStore.state.layers[1].opacity).toBe(0.35)
    fireEvent.change(container.querySelector('[data-testid="opacity"]')!, {target: {value: '100'}})
    // Fully opaque layers carry no opacity.
    expect('opacity' in projectStore.state.layers[1]).toBe(false)
    expect(container.textContent).not.toMatch(/Area|Feather/)
    expect(container.textContent).toContain('White balance')
    // Without a captured canvas input there is nothing to align against.
    expect(container.querySelector<HTMLInputElement>('[data-testid="content-aware"]')!.disabled).toBe(true)
    fireEvent.change(container.querySelector('[data-adjustment="saturation"]')!, {target: {value: '40'}})
    expect(projectStore.state.layers[1].adjustments).toEqual({saturation: 0.4})
    fireEvent.change(container.querySelector('[data-adjustment="saturation"]')!, {target: {value: '0'}})
    // A neutral look is stored as no adjustments at all.
    expect('adjustments' in projectStore.state.layers[1]).toBe(false)
    const maskThumbnails = container.querySelectorAll<HTMLButtonElement>('[data-testid="mask-thumbnail"]')
    expect(maskThumbnails).toHaveLength(1)
    act(() => maskThumbnails[0].click())
    expect(editorStore.state.tool).toBe('mask')
    expect(maskThumbnails[0].getAttribute('aria-pressed')).toBe('true')
    expect(container.querySelectorAll('input[type="range"]')).toHaveLength(5)
    expect(adjustmentSliders()).toEqual([])
    expect(container.querySelector('[data-testid="content-aware"]')).toBeNull()
    expect(container.textContent).toContain('Area')
    expect(container.textContent).toContain('Feather')
    act(() => maskThumbnails[0].click())
    expect(editorStore.state.tool).toBe('frame')
    expect(container.querySelectorAll('input[type="range"]:not([data-adjustment])')).toHaveLength(1)
  })
  test('the base layer has adjustments, but no mask, no alignment and a locked placement', async () => {
    act(() => {
      resetProject({layers: [createLayer('base'), createLayer('top')]})
      editorStore.set({
        selectedLayerId: 'base',
        layersPanelOpen: true,
      })
    })
    const {container} = await renderComponent('LayersPanel')
    expect(container.querySelectorAll('input[type="range"]:not([data-adjustment], [data-testid="opacity"])')).toHaveLength(0)
    expect(container.querySelectorAll('input[type="range"][data-adjustment]')).toHaveLength(6)
    expect(container.querySelector('[data-testid="content-aware"]')).toBeNull()
    expect(container.textContent).not.toContain('Move, resize & rotate')
    expect(container.textContent).toContain('Its placement is locked.')
  })
  test('layer rows hide via the context menu, keep a show button for hidden layers and cycle revisions', async () => {
    act(() => {
      resetProject({layers: [createLayer('base'), createLayer('gen', {
        assetId: 'out-b',
        kind: 'generated',
        name: 'Cat',
        evidence: createEvidence('b'),
        revision: 1,
        revisions: [revision('a'), revision('b'), revision('c')],
      })]})
      editorStore.set({layersPanelOpen: true})
    })
    const {container} = await renderComponent('LayersPanel')
    const rows = () => [...container.querySelectorAll<HTMLElement>('[data-testid="layer-row"]')]
    const selector = () => container.querySelector<HTMLElement>('[data-testid="revision-selector"]')!
    // Visible layers have no eye button.
    expect(rows().some(row => row.querySelector('[aria-label="Hide layer"], [aria-label="Show layer"]'))).toBe(false)
    expect(selector().textContent.replaceAll(/[▸◂]/g, '')).toBe('2/3')
    act(() => selector().querySelector<HTMLButtonElement>('[aria-label^="Show the next"]')!.click())
    expect(projectStore.state.layers[1].assetId).toBe('out-c')
    expect(projectStore.state.layers[1].evidence?.id).toBe('c')
    expect(selector().textContent).toContain('3/3')
    expect(selector().querySelector<HTMLButtonElement>('[aria-label^="Show the next"]')!.disabled).toBe(true)
    // Hovering the collection item of a buried revision highlights the selector instead of the thumbnail.
    act(() => projectStore.set(document => ({
      ...document,
      ingredients: [createIngredient(1, {
        assetId: 'out-a',
        kind: 'generated',
      }), createIngredient(2, {
        assetId: 'out-c',
        kind: 'generated',
      })],
    })))
    act(() => editorStore.set({hoveredCollectionIndex: 1}))
    expect(selector().hasAttribute('data-highlighted')).toBe(true)
    expect(container.querySelector('button[data-highlighted]')).toBeNull()
    act(() => editorStore.set({hoveredCollectionIndex: 2}))
    expect(selector().hasAttribute('data-highlighted')).toBe(false)
    expect(container.querySelectorAll('button[data-highlighted]')).toHaveLength(1)
    act(() => editorStore.set({hoveredCollectionIndex: null}))
    await act(() => projectStore.undo())
    expect(projectStore.state.layers[1].assetId).toBe('out-b')
    const menu = await renderComponent('ContextMenu')
    fireEvent.contextMenu(rows()[0])
    expect(contextMenuStore.state.layerId).toBe('gen')
    const items = menuItems(menu.container)
    expect(items.map(item => item.textContent)).toContain('Reroll')
    act(() => items.find(item => item.textContent === 'Hide layer')!.click())
    await act(() => Promise.resolve())
    expect(projectStore.state.layers[1].visible).toBe(false)
    act(() => container.querySelector<HTMLButtonElement>('[aria-label="Show layer"]')!.click())
    expect(projectStore.state.layers[1].visible).toBe(true)
    expect(container.querySelector('[aria-label="Show layer"]')).toBeNull()
  })
})
describe('layer context menu', () => {
  test('locks the placement of the base layer', async () => {
    act(() => resetProject({layers: [createLayer('base'), createLayer('top')]}))
    const menu = await renderComponent('ContextMenu')
    const transformItem = (layerId: string) => {
      act(() => openContextMenu(10, 10, layerId))
      const item = menuItems(menu.container).find(button => /Transform|placement is locked/.test(button.textContent))!
      const result = {
        label: item.textContent,
        disabled: item.disabled,
      }
      act(() => closeContextMenu())
      return result
    }
    expect(transformItem('base')).toEqual({
      label: 'Base layer placement is locked',
      disabled: true,
    })
    expect(transformItem('top')).toEqual({
      label: 'Transform imported image',
      disabled: false,
    })
  })
})
describe('ZoomIndicator', () => {
  test('appears briefly whenever the zoom level changes', async () => {
    const {zoomIndicatorDuration} = await import('#src/components/ZoomIndicator/index.tsx')
    const setView = (view: Partial<typeof editorStore.state.view>) => act(() => editorStore.set(state => ({
      ...state,
      view: {
        ...state.view,
        ...view,
      },
    })))
    setView({
      x: 0,
      y: 0,
      scale: 1,
    })
    jest.useFakeTimers()
    const {getByTestId} = await renderComponent('ZoomIndicator')
    const indicator = getByTestId('zoom-indicator')
    expect(indicator.hasAttribute('data-visible')).toBe(false)
    // Panning keeps the scale and must not reveal the indicator.
    setView({
      x: 40,
      y: 20,
    })
    expect(indicator.hasAttribute('data-visible')).toBe(false)
    setView({scale: 1.25})
    expect(indicator.hasAttribute('data-visible')).toBe(true)
    expect(indicator.textContent).toBe('125%')
    // A further change restarts the countdown.
    await act(() => jest.advanceTimersByTime(zoomIndicatorDuration / 2))
    setView({scale: 1.5})
    await act(() => jest.advanceTimersByTime(zoomIndicatorDuration - 1))
    expect(indicator.hasAttribute('data-visible')).toBe(true)
    expect(indicator.textContent).toBe('150%')
    await act(() => jest.advanceTimersByTime(1))
    expect(indicator.hasAttribute('data-visible')).toBe(false)
  })
})
describe('ExportDialog', () => {
  test('only opens on request', async () => {
    const {container} = await renderComponent('ExportDialog')
    const dialog = container.querySelector<HTMLDialogElement>('[data-testid="export-dialog"]')!
    expect(dialog.textContent).toBe('')
    act(() => openExportDialog())
    expect(dialog.textContent).toContain('Export image')
    expect(container.querySelector<HTMLSelectElement>('[aria-label="Export region"]')?.value).toBe('frame')
    act(() => container.querySelector<HTMLButtonElement>('[aria-label="Close export"]')!.click())
    expect(exportDialogStore.state.open).toBe(false)
  })
  test('the canvas saves in every format the browser can encode, including lossless WebP', async () => {
    const {container} = await renderComponent('ExportDialog')
    act(() => openExportDialog())
    const buttons = [...container.querySelectorAll<HTMLButtonElement>('[data-testid="export-dialog"] button[type="button"]:not([aria-label])')]
    expect(buttons.map(button => button.textContent)).toEqual(['Save PNG', 'Save JPEG', 'Save WebP', 'Save lossless WebP', 'Copy PNG to clipboard'])
    expect(container.querySelector<HTMLButtonElement>('[data-format="webp-lossless"]')?.title).toBe('lossless · keeps transparency')
    expect(container.querySelector<HTMLButtonElement>('[data-format="jpeg"]')?.title).toContain('white instead of transparent background')
    expect(buttons.every(button => button.disabled)).toBe(true)
  })
  test('collection items get the same export, plus their original file', async () => {
    act(() => resetProject({ingredients: [createIngredient(3, {name: 'Witch'})]}))
    const {container} = await renderComponent('ExportDialog')
    const dialog = container.querySelector<HTMLDialogElement>('[data-testid="export-dialog"]')!
    act(() => openExportDialog(3))
    expect(dialog.open).toBe(true)
    expect(dialog.textContent).toContain('![3] · Witch')
    // The region and resolution only apply to the canvas.
    expect(dialog.querySelector('select')).toBeNull()
    const buttons = [...dialog.querySelectorAll<HTMLButtonElement>('button[type="button"]:not([aria-label])')]
    expect(buttons.map(button => button.textContent)).toEqual(['Save original file', 'Save PNG', 'Save JPEG', 'Save WebP', 'Save lossless WebP', 'Copy PNG to clipboard'])
    // Without the image’s pixels there is nothing to export.
    expect(dialog.querySelector('[role="alert"]')?.textContent).toBe('The image of ![3] is not loaded.')
    expect(buttons.every(button => button.disabled)).toBe(true)
    // Once loaded, it exports at its own resolution.
    await act(() => loadAsset('asset-export-dialog', 1536, 1024))
    act(() => resetProject({ingredients: [createIngredient(3, {
      name: 'Witch',
      assetId: 'asset-export-dialog',
    })]}))
    expect(dialog.querySelector('[role="alert"]')).toBeNull()
    expect(dialog.querySelector('output')?.textContent).toBe(`${(1536).toLocaleString()} × ${(1024).toLocaleString()} px · 1.6 MP`)
    expect(buttons.every(button => button.isConnected && !button.disabled)).toBe(true)
    act(() => resetProject())
    expect(exportDialogStore.state.open).toBe(false)
    expect(dialog.open).toBe(false)
  })
})
