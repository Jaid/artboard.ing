import type {ImageRequest} from '../src/lib/imageApi.ts'
import type {HTTPRequest, KeyInput, Page} from 'puppeteer-core'

import assert from 'node:assert/strict'
import {resolve as resolvePath} from 'node:path'
import {deflateSync} from 'node:zlib'

import puppeteer from 'puppeteer-core'
import {createServer, preview as previewBuild} from 'vite'

import {adjustColor, getAdjustmentParameters} from '../src/lib/adjustments/color.ts'
import catalog from '../src/lib/models/catalog.json'

const candidates = [Bun.env.CHROME_PATH, Bun.which('chrome'), Bun.which('chromium'), 'C:/Program Files/Google/Chrome/Application/chrome.exe', '/usr/bin/google-chrome', '/usr/bin/chromium'].filter((path): path is string => Boolean(path))
const existing = await Promise.all(candidates.map(async path => (await Bun.file(path).exists() ? path : undefined)))
const executablePath = existing.find(Boolean)
if (!executablePath) {
  throw new Error('Chrome was not found. Set CHROME_PATH to a current Chrome/Chromium executable.')
}
await Bun.$`mkdir -p out/test/screenshots`
const redPng = await Bun.file('test/fixtures/red.png').bytes()
const development = Bun.argv.includes('--development')
const server = development ? await createServer({server: {port: 0}}) : await previewBuild({preview: {port: 0}})
if ('listen' in server) {
  await server.listen()
}
const {origin: appOrigin} = new URL(server.resolvedUrls!.local[0])
/** the browser-session key every page starts with, so generations reach the mocked OpenRouter */
const testKey = 'sk-or-v1-browser-test'
const browser = await puppeteer.launch({
  executablePath,
  headless: true,
  args: ['--no-sandbox'],
})
await browser.defaultBrowserContext().setPermission(appOrigin, {
  permission: {name: 'clipboard-read'},
  state: 'granted',
}, {
  permission: {name: 'clipboard-write'},
  state: 'granted',
}, {
  permission: {
    name: 'clipboard-write',
    allowWithoutSanitization: true,
  },
  state: 'granted',
})
const checks: Array<{
  durationMs: number
  name: string
  passed: boolean
}> = []
const errors: Array<string> = []
/** generation requests that reached OpenRouter itself */
const requests: Array<ImageRequest> = []
const proxyHost = 'openrouter-proxy.test'
/** every request that reached the OpenRouter proxy of ?openrouter_host */
const proxyRequests: Array<{
  authorization?: string
  path: string
}> = []
const pending: Array<HTTPRequest> = []
let defer = false
let page: Page
// OpenRouter and the proxy are other origins, which the page may only read with CORS.
const cors = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, content-type',
  'Access-Control-Allow-Methods': 'GET, POST',
}
const output = (image = redPng) => JSON.stringify({
  data: [{
    b64_json: image.toBase64(),
    media_type: 'image/png',
  }],
  usage: {cost: 0.025},
})
/** an RGBA PNG with a gradient, stored without compression, so it is as large as a PNG of its size gets */
const createUncompressedPng = (width: number, height: number) => {
  const stride = width * 4 + 1
  const pixels = new Uint8Array(stride * height)
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const offset = y * stride + 1 + x * 4
      pixels.set([x & 0xFF, y & 0xFF, (x ^ y) & 0xFF, 0xFF], offset)
    }
  }
  const chunk = (type: string, data: Uint8Array) => {
    const bytes = new Uint8Array(12 + data.length)
    const view = new DataView(bytes.buffer)
    view.setUint32(0, data.length)
    bytes.set(Buffer.from(type, 'ascii'), 4)
    bytes.set(data, 8)
    view.setUint32(8 + data.length, Bun.hash.crc32(bytes.subarray(4, 8 + data.length)))
    return bytes
  }
  const header = new Uint8Array(13)
  const view = new DataView(header.buffer)
  view.setUint32(0, width)
  view.setUint32(4, height)
  header.set([8, 6], 8)
  const parts = [new Uint8Array([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A]), chunk('IHDR', header), chunk('IDAT', deflateSync(pixels, {level: 0})), chunk('IEND', new Uint8Array)]
  return new Uint8Array(Buffer.concat(parts))
}
const respond = async (request: HTTPRequest) => {
  try {
    await request.respond({
      status: 200,
      contentType: 'application/json',
      headers: cors,
      body: output(),
    })
  } catch {}
}
const release = async () => {
  defer = false
  for (const request of pending.splice(0)) {
    await respond(request)
  }
}
async function wire(target: Page) {
  target.on('pageerror', error => errors.push(String(error)))
  await target.setRequestInterception(true)
  target.on('request', request => {
    void (async () => {
      const url = new URL(request.url())
      const openRouter = url.hostname === 'openrouter.ai'
      if (!openRouter && url.hostname !== proxyHost) {
        await request.continue()
        return
      }
      if (request.method() === 'OPTIONS') {
        await request.respond({
          status: 204,
          headers: cors,
        })
        return
      }
      if (url.pathname === '/api/v1/images/models') {
        if (!openRouter) {
          proxyRequests.push({path: url.pathname})
        }
        await request.respond({
          status: 200,
          contentType: 'application/json',
          headers: cors,
          body: JSON.stringify(catalog),
        })
        return
      }
      if (url.pathname !== '/api/v1/images') {
        await request.abort()
        return
      }
      if (!openRouter) {
        proxyRequests.push({
          path: url.pathname,
          authorization: request.headers().authorization,
        })
        await respond(request)
        return
      }
      requests.push(JSON.parse(await request.fetchPostData() ?? '{}') as ImageRequest)
      assert.equal(request.headers().authorization, `Bearer ${testKey}`, 'The browser sends its session key straight to OpenRouter.')
      if (defer) {
        pending.push(request)
      } else {
        await respond(request)
      }
    })().catch(error => {
      errors.push(`Interception: ${String(error)}`)
      void request.abort().catch(() => {})
    })
  })
}
async function ready(target: Page) {
  await target.waitForFunction(() => Boolean(globalThis.artboarding?.persistenceStore.state.hydrated), {timeout: 30_000})
  await target.waitForSelector('.monaco-editor textarea', {timeout: 30_000})
}
async function button(label: string, target = page) {
  for (const element of await target.$$('button')) {
    if (await element.evaluate(node => node.textContent.trim()) === label) {
      await element.click()
      return
    }
  }
  throw new Error(`Button not found: ${label}`)
}
async function check(name: string, action: () => Promise<void>) {
  const start = performance.now()
  try {
    await action()
    checks.push({
      name,
      passed: true,
      durationMs: Math.round(performance.now() - start),
    })
    console.log(`PASS ${name}`)
  } catch (error) {
    checks.push({
      name,
      passed: false,
      durationMs: Math.round(performance.now() - start),
    })
    await page.screenshot({path: 'out/test/screenshots/failure.png'}).catch(() => {})
    throw new Error(name, {cause: error})
  }
}
const chord = async (key: 'a' | 'z', shift = false) => {
  await page.keyboard.down('Control')
  if (shift) {
    await page.keyboard.down('Shift')
  }
  await page.keyboard.press(key)
  if (shift) {
    await page.keyboard.up('Shift')
  }
  await page.keyboard.up('Control')
}
/** A held key sends repeated keydowns, not a series of separate requests. */
const holdGenerate = async () => {
  await page.keyboard.down('Control')
  await page.keyboard.down('Enter')
  await page.keyboard.down('Enter')
  await page.keyboard.up('Enter')
  await page.keyboard.up('Control')
}
/** Opens the canvas context menu and answers the native file dialog its item opens. */
async function pickViaMenu(item: string, ...files: Array<string>) {
  const canvas = (await (await page.$('[data-viewport]'))!.boundingBox())!
  await page.mouse.click(canvas.x + 30, canvas.y + canvas.height - 30, {button: 'right'})
  await page.waitForSelector('[role="menu"]')
  const [chooser] = await Promise.all([page.waitForFileChooser(), button(item)])
  await chooser.accept(files.map(file => resolvePath(file)))
}
const generateLabel = () => page.$eval('[data-testid="generate"]', node => node.textContent.trim())
const settle = () => page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))))
async function measureSeam(method?: string) {
  const target = await browser.newPage()
  await wire(target)
  await target.goto(`${appOrigin}/?debug=true${method ? `&feather_method=${method}` : ''}`, {waitUntil: 'networkidle0'})
  await target.waitForFunction(() => Boolean(globalThis.artboarding?.persistenceStore.state.hydrated), {timeout: 30_000})
  const result = await target.evaluate(async () => {
    const h = globalThis.artboarding!
    const make = async (color: string) => {
      const c = new OffscreenCanvas(64, 64)
      const ctx = c.getContext('2d')!
      ctx.fillStyle = color
      ctx.fillRect(0, 0, 64, 64)
      return h.assets.add(await c.convertToBlob({type: 'image/png'}))
    }
    const blue = await make('#0000ff')
    const red = await make('#ff0000')
    const base = {
      id: 'seam-base',
      assetId: blue.id,
      name: 'Blue',
      kind: 'import' as const,
      createdAt: 0,
      visible: true,
      area: 1,
      feather: 0,
      rect: {
        x: 0,
        y: 0,
        width: 300,
        height: 300,
      },
    }
    // an outpainting that overlaps the corner of the base: the base’s right and bottom edges run through its feather band
    const edit = {
      ...base,
      id: 'seam-edit',
      assetId: red.id,
      kind: 'generated' as const,
      feather: 0.6,
      rect: {
        x: 150,
        y: 120,
        width: 300,
        height: 300,
      },
    }
    const {canvas} = h.renderRegion({
      layers: [base, edit],
      region: {
        x: 0,
        y: 0,
        width: 450,
        height: 420,
      },
      size: {
        width: 450,
        height: 420,
      },
      measureEmpty: false,
    })
    const {data} = canvas.getContext('2d')!.getImageData(0, 0, 450, 420)
    const red8 = (x: number, y: number) => data[(y * 450 + x) * 4]
    let seam = 0
    for (let y = 125; y < 290; y++) {
      seam = Math.max(seam, Math.abs(red8(299, y) - red8(300, y)))
    }
    for (let x = 155; x < 290; x++) {
      seam = Math.max(seam, Math.abs(red8(x, 299) - red8(x, 300)))
    }
    return {
      seam,
      blendedEdge: red8(160, 200),
      exposed: [...data.subarray((410 * 450 + 440) * 4, (410 * 450 + 440) * 4 + 4)],
    }
  })
  await target.close()
  return result
}
const swapped = (rect: {
  height: number
  width: number
  x: number
  y: number
}) => ({
  x: rect.x + (rect.width - rect.height) / 2,
  y: rect.y + (rect.height - rect.width) / 2,
  width: rect.height,
  height: rect.width,
})
try {
  page = await browser.newPage()
  await wire(page)
  await page.setViewport({
    width: 1600,
    height: 1000,
  })
  await page.goto(`${appOrigin}/?debug=true&openrouter_key=${testKey}`, {waitUntil: 'networkidle0'})
  await ready(page)
  console.log(`Browser: ${await browser.version()}`)
  await check('Production startup, real Monaco and docked layers', async () => {
    const layout = await page.evaluate(() => {
      const canvas = document.querySelector('[data-viewport]')!.getBoundingClientRect()
      const dock = document.querySelector('[data-testid="layers-panel"]')!.getBoundingClientRect()
      const frame = document.querySelector('[data-testid="frame"]')!.getBoundingClientRect()
      return {
        canvasRight: canvas.right,
        dockLeft: dock.left,
        frameWidth: frame.width,
        frameHeight: frame.height,
        count: document.querySelectorAll('[data-testid="frame"]').length,
      }
    })
    assert.equal(layout.count, 1)
    assert.ok(layout.frameWidth > 100)
    assert.ok(Math.abs(layout.frameWidth - layout.frameHeight) < 1)
    assert.ok(layout.canvasRight <= layout.dockLeft + 1)
  })
  await check('The shortcut overview, menus and popovers leave the canvas alone; buttons keep Space', async () => {
    const overview = 'dialog[aria-label="Keyboard shortcuts"][open]'
    const trigger = 'button[aria-label="Keyboard shortcuts"]'
    const tool = () => page.evaluate(() => globalThis.artboarding!.editorStore.state.tool)
    const cursor = () => page.$eval('[data-viewport]', node => (node as HTMLElement).style.cursor)
    assert.equal(await page.$eval('[data-testid="generate"]', node => node.getAttribute('aria-keyshortcuts')), 'Control+Enter')
    await page.focus('[data-viewport]')
    await page.keyboard.press('i')
    assert.equal(await tool(), 'image')
    await page.keyboard.down('Shift')
    await page.keyboard.press('Slash')
    await page.keyboard.up('Shift')
    await page.waitForSelector(overview)
    const labels = await page.$$eval(`${overview} kbd`, nodes => nodes.map(node => node.textContent))
    for (const label of ['Ctrl+Enter', 'Ctrl+Shift+Z', 'Ctrl+Y', 'Shift+F', '1–9']) {
      assert.ok(labels.includes(label), `Missing shortcut: ${label}`)
    }
    await page.keyboard.press('v')
    await page.keyboard.press('Escape')
    await page.waitForSelector(overview, {hidden: true})
    assert.equal(await tool(), 'image')
    await page.focus(trigger)
    await page.keyboard.press('Space')
    await page.waitForSelector(overview)
    await page.click('[aria-label="Close shortcuts"]')
    await page.waitForSelector(overview, {hidden: true})
    await page.click('[title="Frame aspect ratio"]')
    await page.waitForSelector('[popover="auto"]:popover-open')
    await page.keyboard.press('v')
    await page.keyboard.press('Escape')
    assert.equal(await page.$('[popover="auto"]:popover-open'), null)
    assert.equal(await tool(), 'image')
    await page.focus('[data-viewport]')
    await page.keyboard.down('Space')
    await settle()
    assert.equal(await cursor(), 'grab')
    await page.keyboard.up('Space')
    await settle()
    assert.notEqual(await cursor(), 'grab')
    await page.keyboard.down('Shift')
    await page.keyboard.press('F10')
    await page.keyboard.up('Shift')
    await page.waitForSelector('[role="menu"]')
    await page.keyboard.press('v')
    await page.keyboard.press('Escape')
    await page.waitForSelector('[role="menu"]', {hidden: true})
    assert.equal(await tool(), 'image')
    await page.keyboard.press('v')
    assert.equal(await tool(), 'frame')
  })
  await check('An empty canvas keeps the frame in place and unscalable and pans instead', async () => {
    await settle()
    const before = await page.evaluate(() => ({
      frame: {...globalThis.artboarding!.editorStore.state.frame},
      view: {...globalThis.artboarding!.editorStore.state.view},
      layers: globalThis.artboarding!.projectStore.state.layers.length,
    }))
    assert.equal(before.layers, 0)
    const bounds = (await (await page.$('[data-testid="frame"]'))!.boundingBox())!
    await page.mouse.move(bounds.x + bounds.width / 2, bounds.y + bounds.height / 2)
    await page.mouse.down()
    await page.mouse.move(bounds.x + bounds.width / 2 + 60, bounds.y + bounds.height / 2 + 40, {steps: 8})
    await page.mouse.up()
    await page.keyboard.press('ArrowRight')
    const after = await page.evaluate(() => ({
      frame: {...globalThis.artboarding!.editorStore.state.frame},
      view: {...globalThis.artboarding!.editorStore.state.view},
    }))
    assert.deepEqual(after.frame, before.frame)
    assert.ok(Math.abs(after.view.x - before.view.x - 60) < 1 && Math.abs(after.view.y - before.view.y - 40) < 1, 'Dragging inside the empty frame should pan the view.')
    await page.evaluate(view => globalThis.artboarding!.editorStore.set({view}), before.view)
    await settle()
    // Touching the frame edge reveals no handles, and dragging its corner or edge does not scale it.
    await page.mouse.move(bounds.x + bounds.width, bounds.y + bounds.height / 2)
    await Bun.sleep(150)
    assert.equal(await page.$$eval('[data-corner], [data-edge]', nodes => nodes.length), 0)
    for (const [x, y] of [[bounds.x + bounds.width, bounds.y + bounds.height], [bounds.x + bounds.width, bounds.y + bounds.height / 2]]) {
      await page.mouse.move(x, y)
      await page.mouse.down()
      await page.mouse.move(x + 70, y + 50, {steps: 8})
      await page.mouse.up()
    }
    const scaled = await page.evaluate(() => ({
      frame: {...globalThis.artboarding!.editorStore.state.frame},
      ratio: globalThis.artboarding!.editorStore.state.ratio,
    }))
    assert.deepEqual(scaled.frame, before.frame)
    assert.equal(scaled.ratio, '1:1')
    await page.evaluate(view => globalThis.artboarding!.editorStore.set({view}), before.view)
    await settle()
  })
  await check('PNG imports, SVG reference conversion and native JPEG XL decoding', async () => {
    await pickViaMenu('Import images to canvas…', 'test/fixtures/blue.png')
    await page.waitForFunction(() => globalThis.artboarding?.projectStore.state.layers.length === 1)
    await pickViaMenu('Add images to collection…', 'test/fixtures/red.png', 'test/fixtures/logo.svg')
    await page.waitForFunction(() => globalThis.artboarding?.projectStore.state.ingredients.length === 3)
    await pickViaMenu('Import images to canvas…', 'test/fixtures/red.jxl')
    await page.waitForFunction(() => globalThis.artboarding?.projectStore.state.layers.length === 2)
    const formats = await page.evaluate(async () => {
      const h = globalThis.artboarding!
      const doc = h.projectStore.state
      const svg = h.assets.require(doc.ingredients[2].assetId).blob
      return {
        jxl: h.assets.require(doc.layers[1].assetId).blob.type,
        svg: svg.type,
        svgTransparent: await h.detectTransparency(svg),
        ids: doc.ingredients.map(item => item.index),
        kinds: doc.ingredients.map(item => item.kind),
      }
    })
    // Canvas imports are numbered right away, not only once they are referenced.
    assert.equal(formats.jxl, 'image/webp')
    assert.equal(formats.svg, 'image/webp')
    assert.equal(formats.svgTransparent, false, 'The white background of the SVG, which only has a viewBox, survives its rasterization')
    assert.deepEqual(formats.ids, [1, 2, 3, 4])
    assert.equal(await page.$$eval('[data-testid="ingredient"]', nodes => nodes.length), 4)
    const indices = await page.$$eval('[data-testid="ingredient"]', nodes => nodes.map(node => (node as HTMLElement).dataset.index ?? ''))
    assert.deepEqual(indices.toSorted((a, b) => a.localeCompare(b)), ['1', '2', '3', '4'])
  })
  const prompt = 'The hand should hold a cup of coffee with ![2] printed on it'
  await check('Zero-delay typing preserves every character and implicit canvas reference', async () => {
    const editor = (await page.$('.monaco-editor'))!
    const bounds = (await editor.boundingBox())!
    await page.mouse.click(bounds.x + 50, bounds.y + 22)
    await chord('a')
    await page.keyboard.type(prompt, {delay: 0})
    await page.waitForFunction(text => globalThis.artboarding?.editorStore.state.prompt === text, {}, prompt)
    const preview = await page.evaluate(async () => {
      const result = await globalThis.artboarding!.previewRequest()
      return {
        sources: result.sources,
        errors: result.errors,
      }
    })
    assert.deepEqual(preview.errors, [])
    assert.deepEqual(preview.sources, [{kind: 'canvas'}, {
      kind: 'ingredient',
      index: 2,
    }])
  })
  await check('Described references put the description directly before the image', async () => {
    const preview = await page.evaluate(async () => {
      const h = globalThis.artboarding!
      const previous = h.editorStore.state.prompt
      h.editorStore.set({prompt: 'Please add ![3](this witch) to the image'})
      const result = await h.previewRequest()
      h.editorStore.set({prompt: previous})
      return {
        sources: result.sources,
        text: result.text,
        errors: result.errors,
      }
    })
    assert.deepEqual(preview.errors, [])
    assert.deepEqual(preview.sources, [{kind: 'canvas'}, {
      kind: 'ingredient',
      index: 3,
    }])
    assert.ok(preview.text.includes('Please add this witch [image 2] to the image'), preview.text)
    await page.waitForFunction(text => globalThis.artboarding?.editorStore.state.prompt === text, {}, prompt)
  })
  await check('Collection thumbnails drag into the prompt and onto the canvas', async () => {
    /** drops the second collection entry at a point given as a fraction of the target size plus a pixel offset */
    const dragTo = (selector: string, anchor: {
      dx: number
      dy: number
      fx: number
      fy: number
    }) => page.evaluate((targetSelector, {fx, fy, dx, dy}) => {
      const tile = document.querySelector<HTMLElement>('[data-testid="ingredient"][data-index="2"]')!
      const rect = document.querySelector<HTMLElement>(targetSelector)!.getBoundingClientRect()
      const at = {
        x: rect.left + rect.width * fx + dx,
        y: rect.top + rect.height * fy + dy,
      }
      const dataTransfer = new DataTransfer
      tile.dispatchEvent(new DragEvent('dragstart', {
        bubbles: true,
        cancelable: true,
        dataTransfer,
      }))
      const under = document.elementFromPoint(at.x, at.y)!
      const init = {
        bubbles: true,
        cancelable: true,
        composed: true,
        clientX: at.x,
        clientY: at.y,
        dataTransfer,
      }
      under.dispatchEvent(new DragEvent('dragenter', init))
      under.dispatchEvent(new DragEvent('dragover', init))
      const accepted = !under.dispatchEvent(new DragEvent('drop', init))
      tile.dispatchEvent(new DragEvent('dragend', {
        bubbles: true,
        dataTransfer,
      }))
      return {
        accepted,
        types: [...dataTransfer.types],
      }
    }, selector, anchor)
    const before = await page.evaluate(() => globalThis.artboarding!.editorStore.state.prompt)
    const intoEditor = await dragTo('.monaco-editor .view-lines', {
      fx: 0,
      fy: 0,
      dx: 4,
      dy: 8,
    })
    assert.equal(intoEditor.accepted, true)
    assert.ok(intoEditor.types.includes('application/x-artboarding-ingredient'))
    await page.waitForFunction(previous => globalThis.artboarding!.editorStore.state.prompt !== previous, {}, before)
    const after = await page.evaluate(() => globalThis.artboarding!.editorStore.state.prompt)
    assert.ok(after.startsWith('![2]'), after)
    await page.evaluate(text => globalThis.artboarding!.editorStore.set({prompt: text}), before)
    const layers = await page.evaluate(() => globalThis.artboarding!.projectStore.state.layers.length)
    const onCanvas = await dragTo('[data-viewport]', {
      fx: 0.3,
      fy: 0.3,
      dx: 0,
      dy: 0,
    })
    assert.equal(onCanvas.accepted, true)
    const placed = await page.evaluate(() => {
      const h = globalThis.artboarding!
      const doc = h.projectStore.state
      const layer = doc.layers.at(-1)!
      return {
        count: doc.layers.length,
        assetId: layer.assetId,
        ingredientAssetId: doc.ingredients.find(item => item.index === 2)!.assetId,
        ingredients: doc.ingredients.length,
      }
    })
    assert.equal(placed.count, layers + 1)
    assert.equal(placed.assetId, placed.ingredientAssetId)
    assert.equal(placed.ingredients, 4, 'Placing a collection image must not create a duplicate number')
    await page.evaluate(() => globalThis.artboarding!.actions.undo())
    assert.equal(await page.evaluate(() => globalThis.artboarding!.projectStore.state.layers.length), layers)
  })
  await check('Dragging a tile over the prompt marks the exact drop point, where the reference lands mid-sentence', async () => {
    // Monaco renders a prompt set by the previous check only on its next frame; measuring before would hit the old line.
    await page.waitForFunction(() => {
      const editorPrompt = globalThis.artboarding!.editorStore.state.prompt
      return document.querySelector('.monaco-editor .view-lines')?.textContent.replaceAll('\u{A0}', ' ').startsWith(editorPrompt.slice(0, 24))
    })
    const point = await page.evaluate(() => {
      const walker = document.createTreeWalker(document.querySelector('.monaco-editor .view-lines')!, NodeFilter.SHOW_TEXT)
      for (let node = walker.nextNode(); node; node = walker.nextNode()) {
        const match = /cup\sof/u.exec(node.textContent ?? '')
        if (!match) {
          continue
        }
        const range = document.createRange()
        range.setStart(node, match.index + 3)
        range.collapse(true)
        const rect = range.getBoundingClientRect()
        return {
          x: rect.left,
          y: rect.top + rect.height / 2,
        }
      }
      throw new Error('“cup of” is not rendered in the prompt')
    })
    /**
     * Fires a drag event at whatever is under the drop point right now, like a real drag, because Monaco re-renders its lines while decorations change.
     * A dragleave carries the point and the element the pointer moved on to.
     */
    const dispatch = (type: 'dragend' | 'dragenter' | 'dragleave' | 'dragover' | 'dragstart' | 'drop', to = point) => page.evaluate((eventType, from, at) => {
      const state = globalThis as unknown as {dragData?: DataTransfer}
      state.dragData ??= new DataTransfer
      const tile = document.querySelector<HTMLElement>('[data-testid="ingredient"][data-index="2"]')!
      const target = eventType === 'dragstart' || eventType === 'dragend' ? tile : document.elementFromPoint(from.x, from.y)!
      target.dispatchEvent(new DragEvent(eventType, {
        bubbles: true,
        cancelable: true,
        composed: true,
        clientX: at.x,
        clientY: at.y,
        dataTransfer: state.dragData,
        relatedTarget: eventType === 'dragleave' ? document.elementFromPoint(at.x, at.y) : null,
      }))
      if (eventType === 'dragend') {
        delete state.dragData
      }
    }, type, point, to)
    await dispatch('dragstart')
    await dispatch('dragenter')
    await dispatch('dragover')
    const caret = async () => {
      await settle()
      return page.evaluate(() => {
        const element = [...document.querySelectorAll<HTMLElement>('.monaco-editor .view-overlays .cdr')].find(node => getComputedStyle(node).borderLeftWidth === '2px')
        return element ? element.getBoundingClientRect().toJSON() as DOMRect : null
      })
    }
    const shown = await caret()
    assert.ok(shown, 'A caret marks the drop point')
    assert.ok(Math.abs(shown.left + shown.width / 2 - point.x) < 2.5, `The caret stands at the drop point: ${shown.left} vs. ${point.x}`)
    assert.ok(shown.top <= point.y && shown.bottom >= point.y, 'The caret spans the line under the pointer')
    // Moving along the line moves the caret; leaving the prompt removes it, coming back shows it again.
    const viewport = (await (await page.$('[data-viewport]'))!.boundingBox())!
    await dispatch('dragleave', {
      x: viewport.x + viewport.width / 2,
      y: viewport.y + viewport.height / 2,
    })
    assert.equal(await caret(), null, 'Leaving the prompt removes the caret')
    await dispatch('dragover')
    assert.deepEqual(await caret(), shown, 'Coming back shows the caret again')
    const before = await page.evaluate(() => globalThis.artboarding!.editorStore.state.prompt)
    await dispatch('drop')
    await dispatch('dragend')
    await page.waitForFunction(previous => globalThis.artboarding!.editorStore.state.prompt !== previous, {}, before)
    assert.equal(await page.evaluate(() => globalThis.artboarding!.editorStore.state.prompt), before.replace('cup of', 'cup ![2] of'), 'The reference lands where the caret was, apart from both words')
    assert.equal(await caret(), null, 'Dropping removes the caret')
    await page.evaluate(text => globalThis.artboarding!.editorStore.set({prompt: text}), before)
  })
  await check('Clicking a collection item opens its details with the very menu of its context menu', async () => {
    const promptBefore = await page.evaluate(() => globalThis.artboarding!.editorStore.state.prompt)
    await page.click('[data-testid="ingredient"][data-index="2"] button')
    await page.waitForSelector('[data-testid="collection-dialog"][open]')
    const details = await page.evaluate(() => {
      const dialog = document.querySelector('[data-testid="collection-dialog"]')!
      const image = dialog.querySelector('[data-testid="collection-dialog-image"]')!.getBoundingClientRect()
      const bounds = dialog.getBoundingClientRect()
      const menu = dialog.querySelector<HTMLElement>('[role="menu"]')!
      const menuBounds = menu.getBoundingClientRect()
      const detailsBounds = dialog.querySelector('section')!.getBoundingClientRect()
      return {
        layout: {
          besideImage: menuBounds.left >= image.right,
          belowDetails: menuBounds.top >= detailsBounds.bottom - 1 && Math.abs(menuBounds.left - detailsBounds.left) < 16,
          flat: getComputedStyle(menu).borderTopWidth === '0px' && getComputedStyle(menu).backgroundColor === 'rgba(0, 0, 0, 0)',
          headingHidden: !menu.querySelector('strong')!.checkVisibility(),
        },
        image: {
          width: image.width,
          height: image.height,
        },
        inside: bounds.left >= 0 && bounds.top >= 0 && bounds.right <= innerWidth && bounds.bottom <= innerHeight,
        title: dialog.querySelector('h2')!.textContent,
        items: [...dialog.querySelectorAll('[role="menu"] [role="menuitem"]')].map(node => node.textContent),
        menu: dialog.querySelector('[role="menu"]')!.innerHTML,
        hovered: globalThis.artboarding!.editorStore.state.hoveredCollectionIndex,
      }
    })
    assert.equal(await page.evaluate(() => globalThis.artboarding!.editorStore.state.prompt), promptBefore, 'Clicking a tile no longer inserts its reference')
    assert.deepEqual(details.items, ['Extract subject', 'Export…', 'Delete'])
    assert.ok(Math.max(details.image.width, details.image.height) > 400, `The picture is shown large: ${details.image.width} × ${details.image.height}`)
    assert.ok(details.inside, 'The dialog fits into the window')
    assert.equal(details.title, '2red')
    assert.equal(details.hovered, null, 'The tile does not stay highlighted under the dialog')
    assert.deepEqual(details.layout, {
      besideImage: true,
      belowDetails: true,
      flat: true,
      headingHidden: true,
    }, 'The menu sits flat below the details in the column next to the picture')
    await page.screenshot({path: 'out/test/screenshots/collection-dialog.png'})
    // Arrow keys go through the tiles, even after the focused button vanished with the previous tile.
    const order = await page.evaluate(() => [0, ...globalThis.artboarding!.projectStore.state.ingredients.map(item => item.index)])
    const shown = () => page.evaluate(() => Number(document.querySelector('[data-testid="collection-dialog"] h2 > span')!.textContent))
    const press = async (key: KeyInput) => {
      await page.keyboard.press(key)
      await settle()
      return shown()
    }
    assert.equal(await press('ArrowDown'), order.at(-1), '↓ shows the last item')
    assert.equal(await press('ArrowRight'), 0, '→ wraps around to the frame view')
    assert.equal(await press('ArrowRight'), order[1])
    await page.focus('[data-testid="collection-dialog"] [role="menuitem"]:not(:disabled)')
    assert.equal(await page.evaluate(() => document.activeElement?.getAttribute('role')), 'menuitem')
    assert.equal(await press('ArrowLeft'), 0, '← steps back from a focused menu item')
    assert.equal(await press('ArrowLeft'), order.at(-1), '← keeps working after the menu item vanished')
    assert.equal(await press('ArrowUp'), 0, '↑ shows the frame view')
    await page.keyboard.press('Escape')
    await page.waitForFunction(() => !document.querySelector('[data-testid="collection-dialog"][open]'))
    await page.click('[data-testid="ingredient"][data-index="2"] button', {button: 'right'})
    await page.waitForSelector('[role="menu"][aria-label="Collection context menu"]')
    assert.equal(await page.$eval('[role="menu"][aria-label="Collection context menu"]', node => node.innerHTML), details.menu, 'The dialog shows the very context menu')
    assert.equal(await page.$eval('[role="menu"][aria-label="Collection context menu"]', node => getComputedStyle(node).borderTopWidth), '1px', 'The context menu keeps its floating panel')
    await page.keyboard.press('Escape')
    await page.waitForFunction(() => !document.querySelector('[role="menu"]'))
    // The frame view opens a large live view of ![0]; a click on the backdrop closes it.
    await page.click('[data-testid="frame-view"] button')
    await page.waitForSelector('[data-testid="collection-dialog"][open]')
    await page.waitForFunction(() => (document.querySelector<HTMLCanvasElement>('[data-testid="collection-dialog"] canvas')?.width ?? 0) > 400)
    assert.deepEqual(await page.$$eval('[data-testid="collection-dialog"] [role="menuitem"]', nodes => nodes.map(node => node.textContent)), ['Export…'])
    await page.mouse.click(5, 5)
    await page.waitForFunction(() => !document.querySelector('[data-testid="collection-dialog"][open]'))
    assert.equal(await page.evaluate(() => globalThis.artboarding!.editorStore.state.prompt), promptBefore)
  })
  await check('Transparent collection images are recognized and offer a remembered backdrop in their details', async () => {
    // The worker reads huge images in strips, so a single translucent pixel in the last row has to count as well.
    const detected = await page.evaluate(async () => {
      const h = globalThis.artboarding!
      const detect = async (type: string, {filled = true, hole = false} = {}) => {
        // A canvas encodes to PNG with an alpha channel, whether it uses it or not.
        const canvas = new OffscreenCanvas(3000, 2000)
        const context = canvas.getContext('2d')!
        if (filled) {
          context.fillStyle = '#4080c0'
          context.fillRect(0, 0, canvas.width, canvas.height)
        }
        if (hole) {
          context.clearRect(canvas.width - 1, canvas.height - 1, 1, 1)
        }
        return h.detectTransparency(await canvas.convertToBlob({type}))
      }
      return {
        opaqueRgba: await detect('image/png'),
        lastPixel: await detect('image/png', {hole: true}),
        webp: await detect('image/webp', {filled: false}),
        jpeg: await detect('image/jpeg', {filled: false}),
      }
    })
    assert.deepEqual(detected, {
      opaqueRgba: false,
      lastPixel: true,
      webp: true,
      jpeg: false,
    })
    const added = await page.evaluate(async () => {
      const h = globalThis.artboarding!
      const canvas = new OffscreenCanvas(640, 400)
      const context = canvas.getContext('2d')!
      context.strokeStyle = '#d04080'
      context.lineWidth = 6
      context.strokeRect(40, 40, 560, 320)
      const file = new File([await canvas.convertToBlob({type: 'image/png'})], 'wireframe.png', {type: 'image/png'})
      const before = new Set(h.projectStore.state.ingredients.map(item => item.id))
      await h.actions.addIngredients([file])
      return h.projectStore.state.ingredients.find(item => !before.has(item.id))!
    })
    await page.click(`[data-testid="ingredient"][data-index="${added.index}"] button`)
    await page.waitForSelector('[data-testid="collection-dialog"][open] [data-testid="backdrop-picker"]')
    const backdrop = () => page.$eval('[data-testid="collection-dialog-picture"]', node => getComputedStyle(node).backgroundColor)
    const layout = () => page.evaluate(() => {
      const dialog = document.querySelector('[data-testid="collection-dialog"]')!
      const picture = dialog.querySelector('[data-testid="collection-dialog-picture"]')!.getBoundingClientRect()
      const picker = dialog.querySelector('[data-testid="backdrop-picker"]')!.getBoundingClientRect()
      const figure = dialog.querySelector('figure')!.getBoundingClientRect()
      return {
        below: picker.top >= picture.bottom,
        inside: picker.bottom <= figure.bottom && picker.left >= figure.left && picker.right <= figure.right,
        large: picture.width > 400,
      }
    })
    assert.deepEqual(await layout(), {
      below: true,
      inside: true,
      large: true,
    }, 'The picker sits below the still large picture')
    assert.equal(await page.$eval('[data-testid="backdrop-picker"] [aria-pressed="true"]', node => node.getAttribute('title')), 'Checkerboard')
    await page.click('[data-testid="backdrop-picker"] button[title="White"]')
    assert.equal(await backdrop(), 'rgb(255, 255, 255)')
    assert.equal(await page.evaluate(() => localStorage.getItem('artboarding:backdrop')), '#ffffff')
    await page.screenshot({path: 'out/test/screenshots/collection-dialog-transparent.png'})
    // An opaque image offers no backdrops; its picture keeps the chosen one behind it.
    await page.keyboard.press('ArrowUp')
    await page.keyboard.press('ArrowRight')
    await page.keyboard.press('ArrowRight')
    await page.waitForFunction(() => document.querySelector('[data-testid="collection-dialog"] h2 > span')?.textContent === '2')
    await settle()
    assert.equal(await page.$('[data-testid="backdrop-picker"]'), null, 'The opaque PNG offers no backdrops')
    assert.equal(await backdrop(), 'rgb(255, 255, 255)')
    // Back at the transparent image, its finding is known at once.
    await page.keyboard.press('ArrowDown')
    await page.waitForFunction(index => document.querySelector('[data-testid="collection-dialog"] h2 > span')?.textContent === String(index), {}, added.index)
    assert.notEqual(await page.$('[data-testid="backdrop-picker"]'), null)
    await page.click('[data-testid="backdrop-picker"] button[title="Checkerboard"]')
    assert.equal(await backdrop(), 'rgba(0, 0, 0, 0)')
    await page.keyboard.press('Escape')
    await page.waitForFunction(() => !document.querySelector('[data-testid="collection-dialog"][open]'))
    await page.evaluate(id => globalThis.artboarding!.actions.removeIngredient(id), added.id)
  })
  await check('The frame view at position 0 follows the frame live; collection items export from their context menu', async () => {
    const sample = () => page.$eval('[data-testid="frame-view"] canvas', node => {
      const canvas = node
      const {data} = canvas.getContext('2d')!.getImageData(0, 0, canvas.width, canvas.height)
      let sum = 0
      for (let i = 0; i < data.length; i += 4) {
        sum += data[i] + data[i + 1] * 3 + data[i + 2] * 7 + data[i + 3] * 11
      }
      return {
        width: canvas.width,
        height: canvas.height,
        sum,
      }
    })
    const first = await page.$eval('[data-testid="ingredients"] [data-index]', node => (node as HTMLElement).dataset.index)
    assert.equal(first, '0', 'The frame view must be the first collection tile')
    const frame = await page.evaluate(() => ({...globalThis.artboarding!.editorStore.state.frame}))
    await page.evaluate(() => globalThis.artboarding!.actions.fitFrameToContent())
    await settle()
    await settle()
    const before = await sample()
    assert.ok(before.width > 0 && before.height > 0 && before.sum > 0, 'The frame view shows the artwork inside the frame')
    // Moving the frame half its width changes the view without any further interaction.
    await page.evaluate(() => {
      const {frame: currentFrame} = globalThis.artboarding!.editorStore.state
      globalThis.artboarding!.editorStore.set({frame: {
        ...currentFrame,
        x: currentFrame.x + currentFrame.width / 2,
      }})
    })
    await settle()
    await settle()
    const moved = await sample()
    assert.notEqual(moved.sum, before.sum, 'The frame view must update while the frame moves')
    const firstLayer = await page.evaluate(() => globalThis.artboarding!.projectStore.state.layers[0].id)
    await page.evaluate(id => globalThis.artboarding!.actions.updateLayer(id, {visible: false}), firstLayer)
    await settle()
    await settle()
    const hidden = await sample()
    assert.notEqual(hidden.sum, moved.sum, 'The frame view must update when the artwork changes')
    await page.evaluate(() => globalThis.artboarding!.actions.undo())
    await page.evaluate(value => globalThis.artboarding!.editorStore.set({frame: value}), frame)
    await settle()
    // Collection images open the export dialog, which downloads their original bytes or re-encodes their pixels.
    await page.evaluate(() => {
      const downloads: Array<{
        href: string
        name: string
      }> = []
      const original = Object.getOwnPropertyDescriptor(HTMLAnchorElement.prototype, 'click')
      Object.assign(globalThis, {
        downloads,
        restoreClick: () => {
          if (original) {
            Object.defineProperty(HTMLAnchorElement.prototype, 'click', original)
          } else {
            Reflect.deleteProperty(HTMLAnchorElement.prototype, 'click')
          }
        },
      })
      HTMLAnchorElement.prototype.click = function (this: HTMLAnchorElement) {
        downloads.push({
          name: this.download,
          href: this.href,
        })
      }
    })
    await page.click('[data-testid="ingredient"][data-index="1"] button', {button: 'right'})
    await page.waitForSelector('[role="menu"][aria-label="Collection context menu"]')
    assert.deepEqual(await page.$$eval('[role="menu"] [role="menuitem"]', nodes => nodes.map(node => node.textContent)), ['Extract subject', 'Export…', 'Delete'])
    await button('Export…')
    await page.waitForSelector('[data-testid="export-dialog"][open]')
    assert.equal(await page.$('[aria-label="Export region"]'), null, 'The region only applies to the canvas')
    assert.ok(await page.$('[data-testid="export-dialog"] [data-format="webp-lossless"]'))
    const nextDownload = (count: number) => page.waitForFunction(index => (globalThis as unknown as {downloads: Array<{
      href: string
      name: string
    }>}).downloads[index], {}, count).then(handle => handle.jsonValue() as Promise<{
      href: string
      name: string
    }>)
    await button('Save original file')
    const download = await nextDownload(0)
    const exported = await page.evaluate(async href => {
      const h = globalThis.artboarding!
      const response = await fetch(href)
      const blob = await response.blob()
      const original = h.assets.require(h.projectStore.state.ingredients.find(item => item.index === 1)!.assetId).blob
      const [a, b] = [await blob.bytes(), await original.bytes()]
      return {
        same: a.length === b.length && a.every((byte, i) => byte === b[i]),
        type: blob.type,
        originalType: original.type,
      }
    }, download.href)
    assert.ok(exported.same, 'The original file of a collection image must keep its bytes')
    assert.equal(exported.type, exported.originalType)
    assert.match(download.name, /\.(jpg|jxl|png|svg|webp)$/)
    await button('Save lossless WebP')
    const losslessDownload = await nextDownload(1)
    assert.match(losslessDownload.name, /\.webp$/)
    const lossless = await page.evaluate(async href => {
      const h = globalThis.artboarding!
      const response = await fetch(href)
      const blob = await response.blob()
      const asset = h.assets.require(h.projectStore.state.ingredients.find(item => item.index === 1)!.assetId)
      const [a, b] = await Promise.all([blob, asset.blob].map(async source => {
        const bitmap = await createImageBitmap(source)
        const canvas = new OffscreenCanvas(bitmap.width, bitmap.height)
        const ctx = canvas.getContext('2d')!
        ctx.drawImage(bitmap, 0, 0)
        return ctx.getImageData(0, 0, bitmap.width, bitmap.height).data
      }))
      return {
        type: blob.type,
        same: a.length === b.length && a.every((value, i) => value === b[i]),
      }
    }, losslessDownload.href)
    assert.equal(lossless.type, 'image/webp')
    assert.ok(lossless.same, 'Lossless WebP must keep every pixel of a collection image')
    await page.keyboard.press('Escape')
    await page.waitForFunction(() => !document.querySelector('[data-testid="export-dialog"][open]'))
    await page.evaluate(() => (globalThis as unknown as {restoreClick: () => void}).restoreClick())
    // The frame view opens the raster export dialog, preset to the frame.
    await page.click('[data-testid="frame-view"] button', {button: 'right'})
    await page.waitForSelector('[role="menu"][aria-label="Collection context menu"]')
    await button('Export…')
    await page.waitForSelector('[data-testid="export-dialog"][open]')
    assert.equal(await page.$eval('[aria-label="Export region"]', node => (node as HTMLSelectElement).value), 'frame')
    assert.ok(await page.$eval('[data-testid="export-dialog"]', node => /\d × \d/.test(node.textContent)))
    await page.keyboard.press('Escape')
    await page.waitForFunction(() => !document.querySelector('[data-testid="export-dialog"][open]'))
  })
  await check('Right-clicking a layer row opens its context menu', async () => {
    assert.equal(await page.evaluate(() => globalThis.artboarding!.editorStore.state.selectedLayerId), null, 'New layers are not auto-selected')
    await page.click('[title="Select red"]', {button: 'right'})
    await page.waitForSelector('[role="menu"]')
    await button('Frame it')
    await page.waitForFunction(() => !document.querySelector('[role="menu"]'))
  })
  await check('Frame edge drag snaps aspect ratios without moving the opposite edge', async () => {
    await page.evaluate(() => globalThis.artboarding!.actions.fitViewToFrame())
    await settle()
    const before = await page.evaluate(() => ({...globalThis.artboarding!.editorStore.state.frame}))
    const bounds = (await (await page.$('[data-testid="frame"]'))!.boundingBox())!
    await page.mouse.move(bounds.x + bounds.width, bounds.y + bounds.height / 2)
    await Bun.sleep(150)
    const edge = (await (await page.$('[data-edge="e"]'))!.boundingBox())!
    await page.mouse.move(edge.x + edge.width / 2, edge.y + edge.height / 2)
    await page.mouse.down()
    await page.mouse.move(edge.x + edge.width / 2 + bounds.width * 0.5, edge.y + edge.height / 2, {steps: 12})
    await page.mouse.up()
    const after = await page.evaluate(() => ({
      frame: {...globalThis.artboarding!.editorStore.state.frame},
      ratio: globalThis.artboarding!.editorStore.state.ratio,
    }))
    assert.equal(after.frame.x, before.x)
    assert.equal(after.frame.height, before.height)
    assert.notEqual(after.ratio, '1:1')
    const [w, h] = after.ratio.split(':').map(Number)
    assert.ok(Math.abs(after.frame.width / after.frame.height - w / h) < 1e-8)
  })
  await check('Imported layers resize and rotate; one drag is one undo step', async () => {
    await page.click('[title="Select red"]')
    await button('Move, resize & rotate')
    await settle()
    const before = await page.evaluate(() => ({...globalThis.artboarding!.projectStore.state.layers[1].rect}))
    const corner = (await (await page.$('[data-layer-corner="se"]'))!.boundingBox())!
    await page.mouse.move(corner.x + corner.width / 2, corner.y + corner.height / 2)
    await page.mouse.down()
    await page.mouse.move(corner.x + 45, corner.y + 45, {steps: 8})
    await page.mouse.up()
    const resized = await page.evaluate(() => ({...globalThis.artboarding!.projectStore.state.layers[1].rect}))
    assert.ok(resized.width > before.width)
    assert.ok(Math.abs(resized.width / resized.height - before.width / before.height) < 1e-8)
    await settle()
    const rotate = (await (await page.$('[data-layer-rotate]'))!.boundingBox())!
    await page.mouse.move(rotate.x + rotate.width / 2, rotate.y + rotate.height / 2)
    await page.mouse.down()
    await page.mouse.move(rotate.x + 65, rotate.y + 35, {steps: 10})
    await page.mouse.up()
    const rotated = await page.evaluate(() => globalThis.artboarding!.projectStore.state.layers[1].rotation ?? 0)
    assert.ok(Math.abs(rotated) > 1)
    await chord('z')
    assert.equal(await page.evaluate(() => globalThis.artboarding!.projectStore.state.layers[1].rotation ?? 0), 0)
    await chord('z', true)
    assert.equal(await page.evaluate(() => globalThis.artboarding!.projectStore.state.layers[1].rotation ?? 0), rotated)
  })
  await check('The base layer cannot be moved, resized or rotated', async () => {
    const setup = await page.evaluate(() => {
      const h = globalThis.artboarding!
      const [base, ...others] = h.projectStore.state.layers
      // Only the base stays visible, so pointer presses are guaranteed to hit it.
      for (const layer of others) {
        h.actions.updateLayer(layer.id, {visible: false})
      }
      const frameEnabled = h.editorStore.state.frameEnabled
      h.editorStore.set({frameEnabled: false})
      h.actions.selectLayer(base.id)
      h.editorStore.set({tool: 'image'})
      h.actions.fitViewToContent()
      return {
        id: base.id,
        rect: {...base.rect},
        rotation: base.rotation ?? 0,
        hidden: others.length,
        frameEnabled,
      }
    })
    await settle()
    await settle()
    const placement = () => page.evaluate(id => {
      const layer = globalThis.artboarding!.projectStore.state.layers.find(item => item.id === id)!
      return {
        rect: {...layer.rect},
        rotation: layer.rotation ?? 0,
      }
    }, setup.id)
    assert.equal(await page.$('[data-layer-corner]'), null, 'The base layer has no resize handles')
    assert.equal(await page.$('[data-layer-rotate]'), null, 'The base layer has no rotation handle')
    const viewport = (await (await page.$('[data-viewport]'))!.boundingBox())!
    const view = await page.evaluate(() => ({...globalThis.artboarding!.editorStore.state.view}))
    const start = {
      x: viewport.x + view.x + (setup.rect.x + setup.rect.width / 2) * view.scale,
      y: viewport.y + view.y + (setup.rect.y + setup.rect.height / 2) * view.scale,
    }
    await page.mouse.move(start.x, start.y)
    await page.mouse.down()
    await page.mouse.move(start.x + 60, start.y + 40, {steps: 8})
    await page.mouse.up()
    assert.deepEqual(await placement(), {
      rect: setup.rect,
      rotation: setup.rotation,
    }, 'Dragging the base layer must not move it')
    const panned = await page.evaluate(() => ({...globalThis.artboarding!.editorStore.state.view}))
    assert.ok(Math.abs(panned.x - view.x - 60) < 1 && Math.abs(panned.y - view.y - 40) < 1, 'Dragging the base layer pans the view instead')
    assert.equal(await page.evaluate(() => globalThis.artboarding!.editorStore.state.selectedLayerId), setup.id)
    await page.keyboard.press('ArrowRight')
    await page.keyboard.press('ArrowDown')
    assert.deepEqual(await placement(), {
      rect: setup.rect,
      rotation: setup.rotation,
    }, 'Arrow keys must not nudge the base layer')
    await page.evaluate(original => {
      const h = globalThis.artboarding!
      for (let i = 0; i < original.hidden; i++) {
        h.actions.undo()
      }
      h.editorStore.set({
        tool: 'frame',
        frameEnabled: original.frameEnabled,
      })
      h.actions.selectLayer(null)
    }, setup)
    assert.equal(await page.evaluate(() => globalThis.artboarding!.projectStore.state.layers.every(layer => layer.visible)), true)
  })
  await check('Holding Ctrl+Enter in Monaco produces one Image API call and a locked generated layer', async () => {
    await page.evaluate(() => {
      const h = globalThis.artboarding!
      h.actions.fitFrameToContent()
      h.editorStore.set({tool: 'frame'})
      h.actions.fitViewToFrame()
    })
    const editor = (await (await page.$('.monaco-editor'))!.boundingBox())!
    await page.mouse.click(editor.x + 55, editor.y + 22)
    const count = requests.length
    await holdGenerate()
    await page.waitForFunction(() => globalThis.artboarding?.projectStore.state.layers.length === 3)
    assert.equal(requests.length, count + 1)
    assert.equal(requests.at(-1)!.input_references.length, 2)
    assert.equal(requests.at(-1)!.model, 'google/gemini-nano-banana-3', 'Nano Banana 3 is the default model')
    assert.equal(requests.at(-1)!.background, 'opaque', 'Backgrounds start opaque')
    const state = await page.evaluate(() => {
      const h = globalThis.artboarding!
      const layer = h.projectStore.state.layers.at(-1)!
      const rect = {...layer.rect}
      h.actions.updateLayer(layer.id, {
        rect: {
          ...rect,
          x: rect.x + 100,
        },
        rotation: 90,
      })
      return {
        rect,
        after: h.projectStore.state.layers.at(-1)!.rect,
        rotation: h.projectStore.state.layers.at(-1)!.rotation ?? 0,
        evidence: Boolean(layer.evidence?.canvasAssetId),
        cost: h.editorStore.state.sessionCost,
      }
    })
    assert.deepEqual(state.after, state.rect)
    assert.equal(state.rotation, 0)
    assert.equal(state.evidence, true)
    assert.equal(state.cost, 0.025)
  })
  await check('The generate button names the operation and the frame can be switched off', async () => {
    await page.evaluate(() => {
      const h = globalThis.artboarding!
      h.actions.fitFrameToContent()
      h.editorStore.set({tool: 'frame'})
    })
    const area = await page.evaluate(() => {
      const h = globalThis.artboarding!
      const base = h.projectStore.state.layers[0]
      return {...base.rect}
    })
    const label = async (frame: {
      height: number
      width: number
      x: number
      y: number
    }, expected: string) => {
      await page.evaluate(nextFrame => globalThis.artboarding!.editorStore.set({frame: nextFrame}), frame)
      await page.waitForFunction(labelText => document.querySelector('[data-testid="generate"]')?.textContent.trim() === labelText, {timeout: 3000}, expected).catch(async () => assert.fail(`Expected “${expected}”, got “${await generateLabel()}”`))
    }
    const all = await page.evaluate(() => globalThis.artboarding!.editorStore.state.frame)
    // The button reserves the width of its longest label, so the frame toggle next to it never moves.
    const toggleLeft = () => page.$eval('[data-testid="frame-toggle"]', node => node.getBoundingClientRect().left)
    const positions: Array<number> = []
    await label({
      x: area.x - 10 * area.width,
      y: area.y,
      width: area.width,
      height: area.height,
    }, 'Generate')
    positions.push(await toggleLeft())
    await label({
      x: area.x + area.width / 2,
      y: area.y,
      width: area.width,
      height: area.height,
    }, 'Extend')
    positions.push(await toggleLeft())
    await label({
      x: area.x + area.width / 4,
      y: area.y + area.height / 4,
      width: area.width / 4,
      height: area.height / 4,
    }, 'Patch')
    positions.push(await toggleLeft())
    await label(all, 'Transform')
    positions.push(await toggleLeft())
    assert.ok(Math.max(...positions) - Math.min(...positions) < 0.5, `The frame toggle moved: ${positions.join(', ')}`)
    assert.equal(await page.$eval('[data-testid="frame"]', node => node.textContent), '')
    // Frame off: generations span all artwork, padded to the closest ratio.
    await page.evaluate(() => globalThis.artboarding!.editorStore.set({frame: {
      x: -5000,
      y: -5000,
      width: 100,
      height: 100,
    }}))
    await page.click('[data-testid="frame-toggle"]')
    assert.equal(await page.$('[data-testid="frame"]'), null)
    await page.waitForFunction(() => document.querySelector('[data-testid="generate"]')?.textContent.trim() === 'Transform', {timeout: 3000})
    await page.hover('[data-testid="generate"]')
    await page.waitForSelector('[data-testid="content-region"]')
    const count = requests.length
    const layerCount = await page.evaluate(() => globalThis.artboarding!.projectStore.state.layers.length)
    await page.focus('[data-viewport]')
    await holdGenerate()
    await page.waitForFunction(previous => globalThis.artboarding!.editorStore.state.jobs.length === 0 && globalThis.artboarding!.projectStore.state.layers.length > previous, {}, layerCount)
    assert.equal(requests.length, count + 1)
    const spanned = await page.evaluate(() => {
      const h = globalThis.artboarding!
      const layers = h.projectStore.state.layers
      const generated = layers.at(-1)!
      const xs = layers.slice(0, -1).filter(layer => layer.visible).map(layer => layer.rect)
      const left = Math.min(...xs.map(rect => rect.x))
      const top = Math.min(...xs.map(rect => rect.y))
      const right = Math.max(...xs.map(rect => rect.x + rect.width))
      const bottom = Math.max(...xs.map(rect => rect.y + rect.height))
      const rect = generated.rect
      return {
        covers: rect.x <= left + 1e-6 && rect.y <= top + 1e-6 && rect.x + rect.width >= right - 1e-6 && rect.y + rect.height >= bottom - 1e-6,
        ratio: generated.evidence!.ratio,
        aspect: rect.width / rect.height,
      }
    })
    assert.equal(spanned.covers, true)
    const [width, height] = spanned.ratio.split(':').map(Number)
    assert.ok(Math.abs(spanned.aspect - width / height) < 1e-6)
    assert.equal(requests.at(-1)!.aspect_ratio, spanned.ratio)
    await page.mouse.move(5, 5)
    await page.click('[data-testid="frame-toggle"]')
    await page.waitForSelector('[data-testid="frame"]')
    await page.evaluate(() => {
      const h = globalThis.artboarding!
      h.actions.fitFrameToContent()
      h.actions.fitViewToFrame()
    })
  })
  await check('In-flight edits cannot mutate captured inputs, prompt or result placement', async () => {
    const frame = await page.evaluate(() => ({...globalThis.artboarding!.editorStore.state.frame}))
    const layerCount = await page.evaluate(() => globalThis.artboarding!.projectStore.state.layers.length)
    await page.evaluate(() => globalThis.artboarding!.editorStore.set({prompt: 'A localized detail repair'}))
    defer = true
    await page.click('[data-testid="generate"]')
    for (let i = 0; i < 200 && pending.length < 1; i++) {
      await Bun.sleep(10)
    }
    assert.equal(pending.length, 1)
    await page.evaluate(() => {
      const h = globalThis.artboarding!
      h.editorStore.set({
        prompt: 'A different future request',
        frame: {
          ...h.editorStore.state.frame,
          x: 999,
        },
      })
    })
    await release()
    await page.waitForFunction(count => globalThis.artboarding?.projectStore.state.layers.length === count + 1, {}, layerCount)
    const evidence = await page.evaluate(() => {
      const layer = globalThis.artboarding!.projectStore.state.layers.at(-1)!
      return {
        rect: layer.rect,
        frame: layer.evidence!.frame,
        prompt: layer.evidence!.prompt,
        canvas: layer.evidence!.canvasAssetId,
        output: layer.evidence!.outputAssetId,
      }
    })
    assert.deepEqual(evidence.rect, frame)
    assert.deepEqual(evidence.frame, frame)
    assert.equal(evidence.prompt, 'A localized detail repair')
    assert.ok(evidence.canvas && evidence.canvas !== evidence.output)
  })
  await check('Reroll resends the captured inputs with the current model and adds a revision', async () => {
    const original = await page.evaluate(() => {
      const layer = globalThis.artboarding!.projectStore.state.layers.at(-1)!
      return {
        id: layer.id,
        assetId: layer.assetId,
        compiled: layer.evidence!.compiledPrompt,
        count: globalThis.artboarding!.projectStore.state.layers.length,
      }
    })
    const firstRequest = requests.at(-1)!
    await page.select('[data-testid="model-select"]', 'x-ai/grok-imagine-image-2.0')
    // The prompt changes in the meantime, but a reroll repeats the captured request.
    await page.evaluate(() => globalThis.artboarding!.editorStore.set({prompt: 'Something else entirely'}))
    const count = requests.length
    await page.click('[title="Select A localized detail repair"]', {button: 'right'})
    await page.waitForSelector('[role="menu"]')
    await button('Reroll')
    await page.waitForFunction(id => (globalThis.artboarding!.projectStore.state.layers.find(layer => layer.id === id)?.revisions?.length ?? 0) === 2, {}, original.id)
    assert.equal(requests.length, count + 1)
    const rerolled = requests.at(-1)!
    assert.equal(rerolled.model, 'x-ai/grok-imagine-image-2.0')
    assert.equal(rerolled.background, undefined, 'Grok Imagine lists no background, so none is sent')
    assert.equal(rerolled.prompt, original.compiled)
    assert.deepEqual(rerolled.input_references.map(item => item.image_url.url), firstRequest.input_references.map(item => item.image_url.url), 'A reroll sends the very same input images')
    const state = await page.evaluate(id => {
      const h = globalThis.artboarding!
      const layer = h.projectStore.state.layers.find(item => item.id === id)!
      return {
        count: h.projectStore.state.layers.length,
        assetId: layer.assetId,
        model: layer.evidence!.modelId,
        revision: layer.revision,
      }
    }, original.id)
    assert.equal(state.count, original.count, 'A reroll adds no layer')
    assert.notEqual(state.assetId, original.assetId)
    assert.equal(state.model, 'x-ai/grok-imagine-image-2.0')
    assert.equal(state.revision, 1)
    const selector = () => page.$eval('[data-testid="revision-selector"]', node => node.textContent.replaceAll(/[▸◂]/g, ''))
    assert.equal(await selector(), '2/2')
    await page.click('[aria-label="Show the previous revision of A localized detail repair"]')
    assert.equal(await selector(), '1/2')
    assert.equal(await page.evaluate(id => globalThis.artboarding!.projectStore.state.layers.find(item => item.id === id)!.assetId, original.id), original.assetId)
    await page.select('[data-testid="model-select"]', 'google/gemini-nano-banana-3')
    await page.evaluate(() => globalThis.artboarding!.editorStore.set({prompt: 'A localized detail repair'}))
  })
  await check('Several shots run at once and land in one layer as its revisions', async () => {
    const before = await page.evaluate(() => {
      const h = globalThis.artboarding!
      h.editorStore.set({prompt: 'Three takes on a detail'})
      return {
        layers: h.projectStore.state.layers.length,
        ingredients: h.projectStore.state.ingredients.length,
      }
    })
    await page.select('[data-testid="shots-select"]', '3')
    const count = requests.length
    defer = true
    await page.click('[data-testid="generate"]')
    for (let i = 0; i < 300 && pending.length < 3; i++) {
      await Bun.sleep(10)
    }
    assert.equal(pending.length, 3, 'All shots are sent at once')
    const overlays = await page.$$eval('[data-testid="job-overlay"]', nodes => nodes.map(node => node.textContent))
    assert.equal(overlays.length, 1, 'The shots share one overlay')
    assert.match(overlays[0], /^3 shots · Nano Banana 3 · \d+ s$/)
    assert.equal(await page.$eval('[data-testid="generate"]', node => node.textContent.trim().at(-1)), '3', 'The badge counts every running shot')
    const ghosts = await page.$$eval('[data-testid="generation-job"]', nodes => nodes.map(node => ({
      logo: Boolean(node.querySelector('[data-testid="generation-job-logo"]')),
      last: !node.nextElementSibling || node.nextElementSibling.matches('[data-testid="generation-job"]'),
    })))
    assert.deepEqual(ghosts, Array.from({length: 3}, () => ({
      logo: true,
      last: true,
    })), 'Every requested shot stands at the end of the collection as a ghost with the model logo')
    await release()
    await page.waitForFunction(() => globalThis.artboarding!.editorStore.state.jobs.length === 0)
    assert.equal(await page.$('[data-testid="generation-job"]'), null, 'The collection items take the places of their ghosts')
    const sent = requests.slice(count)
    assert.equal(sent.length, 3)
    assert.ok(sent.every(request => JSON.stringify(request) === JSON.stringify(sent[0])), 'Every shot sends the very same request')
    const state = await page.evaluate(() => {
      const h = globalThis.artboarding!
      const layer = h.projectStore.state.layers.at(-1)!
      return {
        id: layer.id,
        name: layer.name,
        layers: h.projectStore.state.layers.length,
        ingredients: h.projectStore.state.ingredients.length,
        revisions: layer.revisions?.length,
      }
    })
    assert.equal(state.layers, before.layers + 1, 'All shots land in a single new layer')
    assert.equal(state.revisions, 3)
    assert.equal(state.ingredients, before.ingredients + 3, 'Every shot becomes a collection item')
    assert.equal(await page.$eval('[data-testid="revision-selector"]', node => node.textContent.replaceAll(/[▸◂]/g, '')), '3/3')
    // A reroll asks for as many shots, and they join the layer too.
    await page.click(`[title="Select ${state.name}"]`, {button: 'right'})
    await page.waitForSelector('[role="menu"]')
    await button('Reroll 3×')
    await page.waitForFunction(id => (globalThis.artboarding!.projectStore.state.layers.find(layer => layer.id === id)?.revisions?.length ?? 0) === 6 && globalThis.artboarding!.editorStore.state.jobs.length === 0, {}, state.id)
    assert.equal(requests.length, count + 6)
    assert.equal(await page.evaluate(() => globalThis.artboarding!.projectStore.state.layers.length), state.layers, 'Rerolled shots add no layer')
    // Every landed shot is an undo step of its own; undoing all six leaves the project as it was.
    const after = await page.evaluate(() => {
      const h = globalThis.artboarding!
      for (let i = 0; i < 6; i++) {
        h.actions.undo()
      }
      h.actions.selectLayer(null)
      h.editorStore.set({prompt: 'A localized detail repair'})
      return {
        layers: h.projectStore.state.layers.length,
        ingredients: h.projectStore.state.ingredients.length,
      }
    })
    assert.deepEqual(after, before)
    await page.select('[data-testid="shots-select"]', '1')
  })
  await check('Generations with the very same context join one layer, whatever the model and shots', async () => {
    const before = await page.evaluate(() => {
      const h = globalThis.artboarding!
      h.editorStore.set({prompt: 'Takes on the same request'})
      return {
        frame: {...h.editorStore.state.frame},
        layers: h.projectStore.state.layers.length,
        ingredients: h.projectStore.state.ingredients.length,
      }
    })
    const count = requests.length
    const waitForPending = async (expected: number) => {
      for (let i = 0; i < 300 && pending.length < expected; i++) {
        await Bun.sleep(10)
      }
      assert.equal(pending.length, expected)
    }
    const settled = (layers: number) => page.waitForFunction(expected => globalThis.artboarding!.editorStore.state.jobs.length === 0 && globalThis.artboarding!.projectStore.state.layers.length === expected, {}, layers)
    defer = true
    await page.select('[data-testid="shots-select"]', '2')
    await page.click('[data-testid="generate"]')
    await waitForPending(2)
    // While those still run, another model is asked for one more take of the same request.
    await page.select('[data-testid="model-select"]', 'x-ai/grok-imagine-image-2.0')
    await page.select('[data-testid="shots-select"]', '1')
    await page.click('[data-testid="generate"]')
    await waitForPending(3)
    await page.waitForFunction(() => document.querySelectorAll('[data-testid="job-overlay"]').length === 1, {timeout: 3000})
    assert.match(await page.$eval('[data-testid="job-overlay"]', node => node.textContent), /^3 shots · /, 'The joining take shares the overlay')
    await release()
    await settled(before.layers + 1)
    const sent = requests.slice(count)
    assert.deepEqual(sent.map(request => request.model), ['google/gemini-nano-banana-3', 'google/gemini-nano-banana-3', 'x-ai/grok-imagine-image-2.0'])
    assert.deepEqual(sent[2].input_references, sent[0].input_references, 'The joining take sends the very same input images')
    const layerState = () => page.evaluate(() => {
      const h = globalThis.artboarding!
      const layer = h.projectStore.state.layers.findLast(item => item.evidence?.prompt === 'Takes on the same request' && item.revisions)!
      return {
        id: layer.id,
        name: layer.name,
        models: layer.revisions!.map(revision => revision.evidence.modelId),
        sharedCanvas: layer.revisions!.every(revision => revision.evidence.canvasAssetId === layer.revisions![0].evidence.canvasAssetId),
      }
    })
    const first = await layerState()
    assert.deepEqual(first.models.toSorted(), ['google/gemini-nano-banana-3', 'google/gemini-nano-banana-3', 'x-ai/grok-imagine-image-2.0'])
    assert.equal(first.sharedCanvas, true, 'The takes share one captured canvas')
    // Elsewhere, the same prompt is a generation of its own.
    await page.evaluate(frame => globalThis.artboarding!.editorStore.set({frame: {
      ...frame,
      x: frame.x + 20_000,
    }}), before.frame)
    await page.click('[data-testid="generate"]')
    await settled(before.layers + 2)
    // Back in place with the first layer hidden, the canvas inside the frame looks as it did, so the take joins that layer.
    await page.evaluate(({frame, id}) => {
      const h = globalThis.artboarding!
      h.editorStore.set({frame})
      h.actions.updateLayer(id, {visible: false})
    }, {
      frame: before.frame,
      id: first.id,
    })
    await page.click('[data-testid="generate"]')
    await page.waitForFunction(id => globalThis.artboarding!.editorStore.state.jobs.length === 0 && globalThis.artboarding!.projectStore.state.layers.find(layer => layer.id === id)?.revisions?.length === 4, {}, first.id)
    assert.equal(await page.evaluate(() => globalThis.artboarding!.projectStore.state.layers.length), before.layers + 2, 'The take adds no layer')
    const joined = await layerState()
    assert.equal(joined.sharedCanvas, true, 'The joining take reuses the captured canvas')
    // Shown again, the layer is part of the canvas inside the frame, so the next generation patches it with a layer of its own.
    await page.evaluate(id => globalThis.artboarding!.actions.updateLayer(id, {visible: true}), first.id)
    await page.click('[data-testid="generate"]')
    await settled(before.layers + 3)
    // The count of the revision selector opens the viewer, restricted to the revisions of that layer.
    const indices = await page.evaluate(id => {
      const h = globalThis.artboarding!
      const layer = h.projectStore.state.layers.find(item => item.id === id)!
      return layer.revisions!.map(revision => h.projectStore.state.ingredients.find(item => item.assetId === revision.assetId)!.index)
    }, first.id)
    await page.click(`[aria-label="Show the 4 revisions of ${first.name}"]`)
    await page.waitForSelector('[data-testid="collection-dialog"][open]')
    const shown = () => page.evaluate(() => Number(document.querySelector('[data-testid="collection-dialog"] h2 > span')!.textContent))
    const press = async (key: KeyInput) => {
      await page.keyboard.press(key)
      await settle()
      return shown()
    }
    assert.equal(await shown(), indices.at(-1), 'The shown revision opens first')
    assert.equal(await press('ArrowUp'), indices[0], '↑ shows the first revision')
    assert.equal(await press('ArrowLeft'), indices.at(-1), '← wraps around within the revisions')
    assert.equal(await press('ArrowDown'), indices.at(-1), '↓ shows the last revision')
    assert.equal(await press('ArrowRight'), indices[0])
    await page.keyboard.press('Escape')
    await page.waitForFunction(() => !document.querySelector('[data-testid="collection-dialog"][open]'))
    // 4 landed takes in the first layer, one elsewhere, one patch and the two visibility changes
    const after = await page.evaluate(() => {
      const h = globalThis.artboarding!
      for (let i = 0; i < 8; i++) {
        h.actions.undo()
      }
      h.actions.selectLayer(null)
      h.editorStore.set({prompt: 'A localized detail repair'})
      return {
        layers: h.projectStore.state.layers.length,
        ingredients: h.projectStore.state.ingredients.length,
      }
    })
    assert.deepEqual(after, {
      layers: before.layers,
      ingredients: before.ingredients,
    })
    await page.select('[data-testid="model-select"]', 'google/gemini-nano-banana-3')
  })
  await check('Transform presets ignore the prompt and add a collection item with the current model, resolution, background and ratio', async () => {
    const before = await page.evaluate(() => {
      const h = globalThis.artboarding!
      const {background, frame, ratio, resolution} = h.editorStore.state
      const ingredient = h.projectStore.state.ingredients.find(item => item.kind === 'import')!
      h.actions.setRatio('3:2')
      h.actions.setResolution('2K')
      h.editorStore.set({prompt: `Something else entirely ![${ingredient.index}]`})
      return {
        background,
        frame,
        ratio,
        resolution,
        index: ingredient.index,
        name: ingredient.name,
        ingredients: h.projectStore.state.ingredients.length,
        layers: h.projectStore.state.layers.length,
      }
    })
    assert.equal(before.background, 'opaque', 'Backgrounds start opaque')
    await page.select('select[aria-label="Background"]', 'transparent')
    const count = requests.length
    defer = true
    await page.click(`[data-testid="ingredient"][data-index="${before.index}"] button`, {button: 'right'})
    await page.waitForSelector('[role="menu"][aria-label="Collection context menu"]')
    await button('Extract subject')
    for (let i = 0; i < 200 && pending.length < 1; i++) {
      await Bun.sleep(10)
    }
    // While it runs, a placeholder shaped like the requested ratio stands where the result will appear.
    const placeholder = (await page.waitForSelector('[data-testid="transform-job"][data-status="running"]'))!
    const box = (await placeholder.boundingBox())!
    assert.ok(Math.abs(box.width / box.height - 1.5) < 0.05, `The placeholder has the requested ratio: ${box.width} × ${box.height}`)
    assert.equal(await page.$('[data-testid="job-overlay"]'), null, 'A transform has no overlay on the canvas')
    await release()
    await page.waitForFunction(expected => globalThis.artboarding!.projectStore.state.ingredients.length === expected && !globalThis.artboarding!.editorStore.state.jobs.length, {}, before.ingredients + 1)
    assert.equal(requests.length, count + 1)
    const request = requests.at(-1)!
    assert.equal(request.prompt, 'Extract the subject of this image in high quality on a neutral background')
    assert.equal(request.model, 'google/gemini-nano-banana-3')
    assert.equal(request.aspect_ratio, '3:2')
    assert.equal(request.resolution, '2K')
    assert.equal(request.background, 'transparent')
    assert.equal(request.input_references.length, 1, 'The collection image is the only input image')
    const result = await page.evaluate(() => {
      const h = globalThis.artboarding!
      const ingredient = h.projectStore.state.ingredients.at(-1)!
      return {
        index: ingredient.index,
        kind: ingredient.kind,
        name: ingredient.name,
        layers: h.projectStore.state.layers.length,
        prompt: h.editorStore.state.prompt,
      }
    })
    assert.equal(result.kind, 'generated')
    assert.equal(result.name, `Extract subject · ${before.name}`)
    assert.equal(result.layers, before.layers, 'A transform adds no layer')
    assert.equal(result.prompt, `Something else entirely ![${before.index}]`, 'A transform leaves the prompt alone')
    assert.equal(await page.$('[data-testid="transform-job"]'), null)
    // The result keeps its request capture, which its details show.
    await page.click(`[data-testid="ingredient"][data-index="${result.index}"] button`)
    await page.waitForSelector('[data-testid="collection-dialog"][open]')
    const details = await page.evaluate(() => {
      const dialog = document.querySelector('[data-testid="collection-dialog"]')!
      return {
        prompt: dialog.querySelector('[data-testid="collection-dialog-prompt"]')?.textContent,
        inference: Object.fromEntries([...dialog.querySelectorAll('[data-testid="collection-dialog-inference"] dt')].map(term => [term.textContent, term.nextElementSibling?.textContent])),
        inputs: dialog.querySelectorAll('figcaption').length,
      }
    })
    assert.equal(details.prompt, 'Extract the subject of this image in high quality on a neutral background')
    assert.deepEqual([details.inference.Model, details.inference.Ratio, details.inference.Resolution, details.inference.Background, details.inference.Cost], ['Nano Banana 3', '3:2', '2K', 'transparent', '$ 0.0250'])
    assert.equal(details.inputs, 1, 'The collection image was the only input image')
    await page.screenshot({path: 'out/test/screenshots/collection-dialog-generation.png'})
    const shownImage = () => page.$eval('[data-testid="collection-dialog-image"]', image => image.getAttribute('src'))
    const outputUrl = await shownImage()
    const inputUrl = await page.$eval('[data-testid="collection-dialog-inference"] img', image => image.getAttribute('src'))
    assert.notEqual(inputUrl, outputUrl)
    for (const key of ['Digit1', 'Numpad1'] as const) {
      await page.keyboard.down(key)
      assert.equal(await shownImage(), inputUrl)
      await page.keyboard.up(key)
      assert.equal(await shownImage(), outputUrl)
    }
    await page.keyboard.press('Escape')
    await page.waitForFunction(() => !document.querySelector('[data-testid="collection-dialog"][open]'))
    await page.select('select[aria-label="Background"]', before.background)
    await page.evaluate(restore => globalThis.artboarding!.editorStore.set({
      ...restore,
      prompt: 'A localized detail repair',
    }), {
      frame: before.frame,
      ratio: before.ratio,
      resolution: before.resolution,
    })
  })
  await check('Hovering a collection item shows a rich tooltip, unrolls cropped pictures and points out every use', async () => {
    // The revision that is not shown right now is buried in the revision selector.
    const buried = await page.evaluate(() => {
      const h = globalThis.artboarding!
      const layer = h.projectStore.state.layers.at(-1)!
      const assetId = layer.revisions!.find(item => item.assetId !== layer.assetId)!.assetId
      return h.projectStore.state.ingredients.find(item => item.assetId === assetId)!.index
    })
    await page.evaluate(index => globalThis.artboarding!.editorStore.set({prompt: `Use ![${index}] here`}), buried)
    await page.hover(`[data-testid="ingredient"][data-index="${buried}"]`)
    await page.waitForSelector('[data-testid="revision-selector"][data-highlighted]')
    await page.waitForSelector('[data-testid="occurrence"]')
    const highlighted = await page.evaluate(index => [...document.querySelectorAll<HTMLElement>('.monaco-editor .view-lines span')].some(node => Boolean(node.textContent) && `![${index}]`.includes(node.textContent) && getComputedStyle(node).outlineStyle === 'solid'), buried)
    assert.ok(highlighted, 'The reference in the prompt lights up')
    await page.waitForSelector(`[data-testid="ingredient"][data-index="${buried}"] [role="tooltip"]:popover-open`, {timeout: 3000})
    const [tile, tooltip] = await page.$$eval(`[data-testid="ingredient"][data-index="${buried}"], [data-testid="ingredient"][data-index="${buried}"] [role="tooltip"]`, nodes => nodes.map(node => node.getBoundingClientRect().toJSON() as DOMRect))
    assert.ok(tooltip.bottom <= tile.top + 1 || tooltip.top >= tile.bottom - 1, 'The tooltip keeps clear of the tile')
    assert.equal(await page.$eval(`[data-testid="ingredient"][data-index="${buried}"] button`, node => node.hasAttribute('title')), false)
    await page.mouse.move(5, 5)
    await page.waitForFunction(() => !document.querySelector('[data-testid="occurrence"]') && !document.querySelector('[data-highlighted]'))
    // A wide picture is cropped in its tile and unrolls in place.
    const wide = await page.evaluate(async () => {
      const h = globalThis.artboarding!
      const canvas = new OffscreenCanvas(600, 100)
      const context = canvas.getContext('2d')!
      context.fillStyle = '#3a6'
      context.fillRect(0, 0, 600, 100)
      context.fillStyle = '#e33'
      context.fillRect(0, 0, 60, 100)
      const [ingredient] = await h.actions.addIngredients([new File([await canvas.convertToBlob({type: 'image/png'})], 'wide.png', {type: 'image/png'})])
      return ingredient.index
    })
    const wideTile = `[data-testid="ingredient"][data-index="${wide}"]`
    assert.equal(await page.$eval(wideTile, node => (node as HTMLElement).dataset.crop), 'horizontal')
    await page.hover(wideTile)
    await page.waitForSelector(`${wideTile} [data-testid="unrolled"]:popover-open`)
    const unrolled = await page.$eval(`${wideTile} [data-testid="unrolled"]`, node => node.getBoundingClientRect().toJSON() as DOMRect)
    const wideBounds = await page.$eval(wideTile, node => node.getBoundingClientRect().toJSON() as DOMRect)
    assert.ok(Math.abs(unrolled.width / unrolled.height - 6) < 0.05, `The unrolled picture is complete: ${unrolled.width} × ${unrolled.height}`)
    assert.ok(Math.abs(unrolled.height - wideBounds.height) < 1 && unrolled.width > wideBounds.width)
    await page.mouse.move(5, 5)
    await page.waitForFunction(selector => !document.querySelector(`${selector} [data-testid="unrolled"]:popover-open`), {}, wideTile)
    await page.click(`${wideTile} button`, {button: 'right'})
    await page.waitForSelector('[role="menu"][aria-label="Collection context menu"]')
    await button('Delete')
    await page.waitForFunction(selector => !document.querySelector(selector), {}, wideTile)
    assert.equal(await page.evaluate(() => globalThis.artboarding!.editorStore.state.hoveredCollectionIndex), null)
    await page.evaluate(() => globalThis.artboarding!.editorStore.set({prompt: 'A localized detail repair'}))
  })
  await check('Layer opacity is an image control and renders translucently; hiding lives in the context menu', async () => {
    const id = await page.evaluate(() => globalThis.artboarding!.projectStore.state.layers.at(-1)!.id)
    assert.equal(await page.$('[aria-label="Hide layer"]'), null, 'Visible layers have no eye button')
    await page.click('[title="Select A localized detail repair"]')
    const slider = (await page.waitForSelector('[data-testid="opacity"]'))!
    await slider.evaluate(node => {
      const input = node as HTMLInputElement
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, '50')
      input.dispatchEvent(new Event('input', {bubbles: true}))
    })
    await page.waitForFunction(layerId => globalThis.artboarding!.projectStore.state.layers.find(item => item.id === layerId)!.opacity === 0.5, {}, id)
    const alpha = await page.evaluate(layerId => {
      const h = globalThis.artboarding!
      const layer = h.projectStore.state.layers.find(item => item.id === layerId)!
      const {canvas} = h.renderRegion({
        layers: [layer],
        region: layer.rect,
        size: {
          width: 8,
          height: 8,
        },
        measureEmpty: false,
      })
      return canvas.getContext('2d')!.getImageData(4, 4, 1, 1).data[3]
    }, id)
    assert.ok(Math.abs(alpha - 128) <= 2, `alpha ${alpha}`)
    await page.evaluate(layerId => globalThis.artboarding!.actions.updateLayer(layerId, {opacity: 1}), id)
    await page.click('[title="Select A localized detail repair"]', {button: 'right'})
    await page.waitForSelector('[role="menu"]')
    await button('Hide layer')
    await page.waitForSelector('[aria-label="Show layer"]')
    await page.click('[aria-label="Show layer"]')
    await page.waitForFunction(layerId => globalThis.artboarding!.projectStore.state.layers.find(item => item.id === layerId)!.visible, {}, id)
    assert.equal(await page.$('[aria-label="Show layer"]'), null)
    await page.evaluate(() => {
      globalThis.artboarding!.actions.selectLayer(null)
      globalThis.artboarding!.editorStore.set({tool: 'frame'})
    })
  })
  await check('Content-aware alignment is analyzed once and then toggles instantly', async () => {
    const id = await page.evaluate(() => globalThis.artboarding!.projectStore.state.layers.at(-1)!.id)
    await page.click('[title="Select A localized detail repair"]')
    const toggle = await page.waitForSelector('[data-testid="content-aware"]:not(:disabled)')
    const start = performance.now()
    await toggle!.click()
    await page.waitForFunction(layerId => {
      const layer = globalThis.artboarding!.projectStore.state.layers.find(item => item.id === layerId)!
      return layer.contentAware === true && Boolean(layer.alignment)
    }, {timeout: 30_000}, id)
    console.log(`  first analysis took ${Math.round(performance.now() - start)} ms`)
    const toggles = await page.evaluate(async layerId => {
      const h = globalThis.artboarding!
      const results: Array<{
        checked: boolean
        enabled: boolean | undefined
        ms: number
      }> = []
      for (let index = 0; index < 4; index++) {
        const input = document.querySelector<HTMLInputElement>('[data-testid="content-aware"]')!
        const begin = performance.now()
        input.click()
        results.push({
          ms: performance.now() - begin,
          enabled: h.projectStore.state.layers.find(item => item.id === layerId)!.contentAware,
          checked: false,
        })
        await new Promise(resolve => requestAnimationFrame(resolve))
        results.at(-1)!.checked = document.querySelector<HTMLInputElement>('[data-testid="content-aware"]')!.checked
      }
      return results
    }, id)
    // Cached toggles update the document synchronously, without another worker round trip.
    assert.deepEqual(toggles.map(item => item.enabled), [false, true, false, true])
    assert.deepEqual(toggles.map(item => item.checked), [false, true, false, true])
    assert.ok(toggles.every(item => item.ms < 100), JSON.stringify(toggles))
    await page.click('[data-testid="content-aware"]')
    assert.equal(await page.evaluate(layerId => globalThis.artboarding!.projectStore.state.layers.find(item => item.id === layerId)!.contentAware, id), false)
  })
  await check('Adjustment sliders edit the selected layer and render like the reference color math', async () => {
    const id = await page.evaluate(() => globalThis.artboarding!.editorStore.state.selectedLayerId!)
    assert.deepEqual(await page.$$eval('[data-testid="adjustments"] [data-adjustment]', nodes => nodes.map(node => (node as HTMLElement).dataset.adjustment)), ['brightness', 'contrast', 'gamma', 'saturation', 'vibrance', 'temperature'])
    await page.focus('[data-adjustment="saturation"]')
    for (let index = 0; index < 10; index++) {
      await page.keyboard.press('ArrowRight')
    }
    assert.deepEqual(await page.evaluate(layerId => globalThis.artboarding!.projectStore.state.layers.find(item => item.id === layerId)!.adjustments, id), {saturation: 0.1})
    await button('Reset adjustments')
    assert.equal(await page.evaluate(layerId => globalThis.artboarding!.projectStore.state.layers.find(item => item.id === layerId)!.adjustments, id), undefined)
    const adjustments = {
      brightness: 0.15,
      contrast: 0.3,
      gamma: -0.2,
      saturation: 0.4,
      vibrance: 0.5,
      temperature: -0.35,
    }
    const sample = await page.evaluate(async settings => {
      const h = globalThis.artboarding!
      const side = 48
      const source = new OffscreenCanvas(side, side)
      const context = source.getContext('2d')!
      const hue = context.createLinearGradient(0, 0, side, 0)
      for (let stop = 0; stop <= 6; stop++) {
        hue.addColorStop(stop / 6, `hsl(${stop * 60} 80% 50%)`)
      }
      context.fillStyle = hue
      context.fillRect(0, 0, side, side)
      const shade = context.createLinearGradient(0, 0, 0, side - 8)
      shade.addColorStop(0, 'rgb(255 255 255 / 70%)')
      shade.addColorStop(0.5, 'transparent')
      shade.addColorStop(1, 'rgb(0 0 0 / 70%)')
      context.fillStyle = shade
      context.fillRect(0, 0, side, side)
      context.clearRect(0, side - 8, side, 8)
      // semi-transparent rows catch premultiplied-alpha mistakes
      context.fillStyle = 'rgb(200 90 50 / 40%)'
      context.fillRect(0, side - 8, side / 2, 4)
      context.fillStyle = 'rgb(40 120 220 / 75%)'
      context.fillRect(side / 2, side - 8, side / 2, 4)
      const asset = await h.assets.add(await source.convertToBlob({type: 'image/png'}))
      const layer = {
        id: 'adjusted',
        assetId: asset.id,
        name: 'Adjusted',
        kind: 'import' as const,
        createdAt: 0,
        visible: true,
        area: 1,
        feather: 0,
        rect: {
          x: 0,
          y: 0,
          width: side,
          height: side,
        },
      }
      const read = (layerAdjustments?: typeof settings) => [...h.renderRegion({
        layers: [{
          ...layer,
          adjustments: layerAdjustments,
        }],
        region: layer.rect,
        size: {
          width: side,
          height: side,
        },
        measureEmpty: false,
      }).canvas.getContext('2d')!.getImageData(0, 0, side, side).data]
      const probe = new OffscreenCanvas(1, 1)
      return {
        source: read(),
        adjusted: read(settings),
        webgl: probe.getContext('webgl2') !== null,
      }
    }, adjustments)
    const parameters = getAdjustmentParameters(adjustments)
    let changed = 0
    let maxDifference = 0
    for (let index = 0; index < sample.source.length; index += 4) {
      if (sample.source[index + 3] === 0) {
        assert.equal(sample.adjusted[index + 3], 0, 'Transparent pixels stay transparent')
        continue
      }
      const expected = adjustColor([sample.source[index] / 255, sample.source[index + 1] / 255, sample.source[index + 2] / 255], parameters).map(value => Math.round(value * 255))
      assert.equal(sample.adjusted[index + 3], sample.source[index + 3], 'Adjustments keep alpha')
      // Premultiplied storage quantizes translucent colors more coarsely.
      const tolerance = 255 / sample.source[index + 3] - 1
      for (let channel = 0; channel < 3; channel++) {
        maxDifference = Math.max(maxDifference, Math.abs(expected[channel] - sample.adjusted[index + channel]) - tolerance)
        changed += sample.source[index + channel] === sample.adjusted[index + channel] ? 0 : 1
      }
    }
    console.log(`  ${sample.webgl ? 'WebGL 2' : 'CPU fallback'} · max channel deviation beyond alpha quantization ${maxDifference.toFixed(2)}`)
    assert.ok(changed > sample.source.length / 4, 'Adjustments must visibly change the pixels')
    assert.ok(maxDifference <= 2, `Rendered adjustments deviate from the reference by ${maxDifference}`)
    await page.evaluate(() => {
      const h = globalThis.artboarding!
      h.actions.selectLayer(null)
      h.editorStore.set({hoveredLayerId: null})
    })
  })
  await check('The mask thumbnail enters mask mode, hides the frame and exposes contracted/feather bounds', async () => {
    const defaults = await page.evaluate(() => {
      const h = globalThis.artboarding!
      const layer = h.projectStore.state.layers.at(-1)!
      return {
        area: layer.area,
        feather: layer.feather,
        selected: h.editorStore.state.selectedLayerId === layer.id,
      }
    })
    assert.deepEqual(defaults, {
      area: 1,
      feather: 0,
      selected: false,
    }, 'Generated layers default to a 100% area, unfeathered mask and are not auto-selected')
    assert.equal(await page.$$eval('[data-testid="mask-thumbnail"]', nodes => nodes.length), await page.evaluate(() => globalThis.artboarding!.projectStore.state.layers.length - 1), 'Every non-base layer has a mask thumbnail')
    await page.click('[aria-label="Edit the mask of A localized detail repair"]')
    assert.equal(await page.evaluate(() => {
      const h = globalThis.artboarding!
      return h.editorStore.state.tool === 'mask' && h.editorStore.state.selectedLayerId === h.projectStore.state.layers.at(-1)!.id
    }), true)
    assert.equal(await page.$('[data-testid="frame"]'), null)
    await page.evaluate(() => {
      const h = globalThis.artboarding!
      const layer = h.projectStore.state.layers.at(-1)!
      h.actions.updateLayer(layer.id, {
        area: 0.25,
        feather: 0.5,
        roundness: 0.3,
      })
      h.editorStore.set({hoveredLayerId: layer.id})
    })
    await page.waitForSelector('[data-testid="mask-outline"]')
    assert.ok(await page.$('[data-testid="feather-outline"]'))
    await page.evaluate(() => {
      const h = globalThis.artboarding!
      h.editorStore.set({frame: {...h.projectStore.state.layers.at(-1)!.rect}})
      h.actions.fitViewToFrame()
    })
    await settle()
    const outline = (await (await page.$('[data-testid="layer-outline"]'))!.boundingBox())!
    const before = await page.evaluate(() => globalThis.artboarding!.projectStore.state.layers.at(-1)!.offsetX ?? 0)
    await page.mouse.move(outline.x + outline.width / 2, outline.y + outline.height / 2)
    await page.mouse.down()
    await page.mouse.move(outline.x + outline.width / 2 + 20, outline.y + outline.height / 2 + 10, {steps: 6})
    await page.mouse.up()
    assert.notEqual(await page.evaluate(() => globalThis.artboarding!.projectStore.state.layers.at(-1)!.offsetX ?? 0), before)
    await page.keyboard.press('Escape')
    await page.waitForSelector('[data-testid="frame"]')
  })
  await check('Canceling a running request adds no late layer', async () => {
    const count = await page.evaluate(() => globalThis.artboarding!.projectStore.state.layers.length)
    defer = true
    await page.click('[data-testid="generate"]')
    for (let i = 0; i < 200 && pending.length < 1; i++) {
      await Bun.sleep(10)
    }
    await page.click('[title="Cancel generation"]')
    await release()
    await Bun.sleep(200)
    assert.equal(await page.evaluate(() => globalThis.artboarding!.projectStore.state.layers.length), count)
    assert.equal(await page.evaluate(() => globalThis.artboarding!.editorStore.state.jobs.length), 0)
  })
  await check('Pixel regression: isolated masks preserve the opaque base and exposed outer edge', async () => {
    const pixels = await page.evaluate(async () => {
      const h = globalThis.artboarding!
      const make = async (color: string) => {
        const c = new OffscreenCanvas(100, 100)
        const ctx = c.getContext('2d')!
        ctx.fillStyle = color
        ctx.fillRect(0, 0, 100, 100)
        return h.assets.add(await c.convertToBlob({type: 'image/png'}))
      }
      const blue = await make('#0000ff')
      const red = await make('#ff0000')
      const base = {
        id: 'pixel-base',
        assetId: blue.id,
        name: 'Blue',
        kind: 'import' as const,
        createdAt: 0,
        visible: true,
        area: 1,
        feather: 0,
        rect: {
          x: 0,
          y: 0,
          width: 100,
          height: 100,
        },
      }
      const edit = {
        ...base,
        id: 'pixel-edit',
        assetId: red.id,
        kind: 'generated' as const,
        feather: 0.5,
        rect: {
          x: 50,
          y: 0,
          width: 100,
          height: 100,
        },
      }
      const canvas = h.renderRegion({
        layers: [base, edit],
        region: {
          x: 0,
          y: 0,
          width: 150,
          height: 100,
        },
        size: {
          width: 150,
          height: 100,
        },
      }).canvas
      const ctx = canvas.getContext('2d')!
      const at = (x: number, y: number) => [...ctx.getImageData(x, y, 1, 1).data]
      return {
        base: at(25, 50),
        overlap: at(51, 50),
        outside: at(149, 50),
      }
    })
    assert.deepEqual(pixels.base, [0, 0, 255, 255])
    assert.equal(pixels.overlap[3], 255)
    assert.ok(pixels.overlap[2] > 200)
    assert.deepEqual(pixels.outside, [255, 0, 0, 255])
  })
  await check('?feather_method selects the feather; smooth hides where the artwork below ends', async () => {
    const smooth = await measureSeam()
    const distance = await measureSeam('distance')
    console.log(`  largest step across the underlying edge · smooth ${smooth.seam} · distance ${distance.seam}`)
    assert.ok(distance.seam > 200, 'The original method shows the underlying edge as a hard line.')
    assert.ok(smooth.seam < 24, 'The smooth method must not show the underlying edge as a hard line.')
    for (const result of [smooth, distance]) {
      assert.ok(result.blendedEdge < 30, 'The layer edge over artwork stays blended.')
      assert.deepEqual(result.exposed, [255, 0, 0, 255])
    }
  })
  await check('Native-detail export keeps a tiny high-density patch; all raster encodings decode', async () => {
    const result = await page.evaluate(async () => {
      const h = globalThis.artboarding!
      await h.newProject()
      const make = async (side: number, color: string) => {
        const canvas = new OffscreenCanvas(side, side)
        const ctx = canvas.getContext('2d')!
        ctx.fillStyle = color
        ctx.fillRect(0, 0, side, side)
        return h.assets.add(await canvas.convertToBlob({type: 'image/png'}))
      }
      const base = await make(128, '#0000ff')
      const detail = await make(512, '#ff0000')
      const common = {
        createdAt: 0,
        visible: true,
        area: 1,
        feather: 0,
      }
      const layers = [{
        ...common,
        id: 'detail-base',
        assetId: base.id,
        name: 'Base',
        kind: 'import' as const,
        rect: {
          x: 0,
          y: 0,
          width: 128,
          height: 128,
        },
      }, {
        ...common,
        id: 'detail-patch',
        assetId: detail.id,
        name: 'Detail',
        kind: 'generated' as const,
        rect: {
          x: 48,
          y: 48,
          width: 32,
          height: 32,
        },
      }]
      h.projectStore.reset({
        layers,
        ingredients: [],
        nextIngredientIndex: 1,
      })
      h.editorStore.set({
        frame: {
          x: 0,
          y: 0,
          width: 128,
          height: 128,
        },
        exportMode: 'detail',
      })
      const plan = h.getExportPlan(layers, {
        x: 0,
        y: 0,
        width: 128,
        height: 128,
      })
      const formats = []
      for (const format of h.getExportFormats()) {
        const blob = await h.renderExport({scope: 'content'}, format)
        const image = await createImageBitmap(blob)
        formats.push({
          id: format.id,
          expectedType: format.mediaType,
          type: blob.type,
          width: image.width,
          height: image.height,
        })
        image.close()
      }
      const png = await h.renderExport({scope: 'content'}, h.getExportFormats()[0])
      if (isSecureContext) {
        await navigator.clipboard.write([new ClipboardItem({'image/png': png})])
        const items = await navigator.clipboard.read()
        if (!items.some(item => item.types.includes('image/png'))) {
          throw new Error('PNG clipboard read-back failed.')
        }
      }
      return {
        plan,
        formats,
      }
    })
    assert.equal(result.plan.width, 2048)
    assert.equal(result.plan.height, 2048)
    assert.ok(result.formats.some(format => format.id === 'png'))
    assert.ok(result.formats.every(format => format.type === format.expectedType))
    assert.ok(result.formats.every(item => item.width === 2048 && item.height === 2048))
  })
  await check('Portable projects remap asset identity and autosave restores the same pixels', async () => {
    const result = await page.evaluate(async () => {
      const h = globalThis.artboarding!
      const originalId = h.projectStore.state.layers[0].assetId
      const serialized = await h.serializeProject()
      await h.openPortableProject(new Blob([serialized], {type: 'application/json'}))
      const newId = h.projectStore.state.layers[0].assetId
      await h.flushAutosave()
      return {
        different: originalId !== newId,
        count: h.projectStore.state.layers.length,
        format: (JSON.parse(serialized) as {format: string}).format,
      }
    })
    assert.equal(result.different, true)
    assert.equal(result.format, 'artboarding')
    assert.equal(result.count, 2)
    await page.reload({waitUntil: 'networkidle0'})
    await ready(page)
    assert.equal(await page.evaluate(() => globalThis.artboarding!.projectStore.state.layers.length), 2)
  })
  await check('Rotating and flipping a collection entry keeps every layer of it in sync, losslessly and undoably', async () => {
    const setup = await page.evaluate(async () => {
      const h = globalThis.artboarding!
      await h.newProject()
      // Every pixel of the 6 × 4 source has its own opaque color.
      const canvas = new OffscreenCanvas(6, 4)
      const ctx = canvas.getContext('2d')!
      const pixels = ctx.createImageData(6, 4)
      for (let i = 0; i < 24; i++) {
        pixels.data.set([i * 10, 255 - i * 10, i * 37 % 256, 255], i * 4)
      }
      ctx.putImageData(pixels, 0, 0)
      await h.actions.importLayers([new File([await canvas.convertToBlob({type: 'image/png'})], 'pattern.png', {type: 'image/png'})])
      const layer = h.projectStore.state.layers[0]
      h.actions.addLayer({
        ...layer,
        id: 'pattern-copy',
        rotation: 30,
        rect: {
          x: 100,
          y: 50,
          width: 60,
          height: 40,
        },
      })
      h.actions.fitViewToContent()
      const ingredient = h.projectStore.state.ingredients[0]
      return {
        sourceAssetId: ingredient.assetId,
        thumbnail: ingredient.thumbnail,
        index: ingredient.index,
        rects: h.projectStore.state.layers.map(item => ({...item.rect})),
      }
    })
    const state = () => page.evaluate(async () => {
      const h = globalThis.artboarding!
      const doc = h.projectStore.state
      const ingredient = doc.ingredients[0]
      const asset = h.assets.require(ingredient.assetId)
      // This callback runs in Chromium, so its helpers must be serialized with it.
      // eslint-disable-next-line unicorn/consistent-function-scoping
      const read = (bitmap: ImageBitmap) => {
        const canvas = new OffscreenCanvas(bitmap.width, bitmap.height)
        const ctx = canvas.getContext('2d')!
        ctx.drawImage(bitmap, 0, 0)
        return [...ctx.getImageData(0, 0, bitmap.width, bitmap.height).data]
      }
      const decoded = await createImageBitmap(asset.blob)
      return {
        ingredient: {
          assetId: ingredient.assetId,
          sourceAssetId: ingredient.sourceAssetId,
          rotation: ingredient.rotation,
          flip: ingredient.flip,
          thumbnail: ingredient.thumbnail,
        },
        layers: doc.layers.map(item => ({
          assetId: item.assetId,
          rect: {...item.rect},
          rotation: item.rotation ?? 0,
        })),
        type: asset.blob.type,
        width: asset.width,
        height: asset.height,
        pixels: read(decoded),
        source: ingredient.sourceAssetId ? read(h.assets.require(ingredient.sourceAssetId).bitmap) : undefined,
      }
    })
    const openMenu = async () => {
      await page.click(`[data-testid="ingredient"][data-index="${setup.index}"] button`, {button: 'right'})
      await page.waitForSelector('[role="menu"][aria-label="Collection context menu"] [data-testid="collection-rotation"]:not(:disabled)')
    }
    const closeMenu = async () => {
      await page.focus('[data-testid="collection-rotation"]')
      await page.keyboard.press('Escape')
      await page.waitForFunction(() => !document.querySelector('[role="menu"]'))
    }
    await openMenu()
    assert.deepEqual(await page.$eval('[data-testid="collection-rotation"]', node => [...(node as HTMLSelectElement).options].map(option => option.textContent)), ['0°', '90° clockwise', '90° counterclockwise', '180°'])
    assert.deepEqual(await page.$eval('[data-testid="collection-flip"]', node => [...(node as HTMLSelectElement).options].map(option => option.textContent)), ['None', 'Horizontal', 'Vertical'])
    await page.select('[data-testid="collection-rotation"]', '90')
    await page.waitForFunction(() => globalThis.artboarding!.projectStore.state.ingredients[0].rotation === 90)
    // The menu stays open, so the flip can be set right away.
    await page.select('[data-testid="collection-flip"]', 'horizontal')
    await page.waitForFunction(() => globalThis.artboarding!.projectStore.state.ingredients[0].flip === 'horizontal')
    const turned = await state()
    assert.equal(turned.ingredient.sourceAssetId, setup.sourceAssetId)
    assert.notEqual(turned.ingredient.assetId, setup.sourceAssetId)
    assert.notEqual(turned.ingredient.thumbnail, setup.thumbnail, 'The thumbnail shows the new orientation')
    assert.equal(turned.type, 'image/webp')
    assert.equal(turned.width, 4)
    assert.equal(turned.height, 6)
    // A clockwise quarter turn followed by a horizontal mirror transposes the picture, pixel-exactly.
    const expected = Array.from({length: 24}, (_, i) => {
      const x = i % 4
      const y = Math.floor(i / 4)
      const from = (x * 6 + y) * 4
      return turned.source!.slice(from, from + 4)
    }).flat()
    assert.deepEqual(turned.pixels, expected, 'The stored pixels must be exactly the transformed original')
    assert.ok(turned.layers.every(item => item.assetId === turned.ingredient.assetId), 'Every layer of the entry shows the transformed image')
    assert.deepEqual(turned.layers.map(item => item.rect), setup.rects.map(swapped), 'Quarter turns turn the layer rects around their centers')
    assert.deepEqual(turned.layers.map(item => item.rotation), [0, 30], 'Layer rotations stay independent')
    assert.equal(await page.$eval('[data-testid="collection-rotation"]', node => (node as HTMLSelectElement).value), '90')
    assert.equal(await page.$eval('[data-testid="collection-flip"]', node => (node as HTMLSelectElement).value), 'horizontal')
    await closeMenu()
    // Each choice is one undo step.
    await page.evaluate(() => globalThis.artboarding!.actions.undo())
    assert.deepEqual(await page.evaluate(() => {
      const ingredient = globalThis.artboarding!.projectStore.state.ingredients[0]
      return [ingredient.rotation, ingredient.flip ?? 'none']
    }), [90, 'none'])
    await page.evaluate(() => globalThis.artboarding!.actions.undo())
    const undone = await state()
    assert.equal(undone.ingredient.assetId, setup.sourceAssetId)
    assert.equal(undone.ingredient.sourceAssetId, undefined)
    assert.deepEqual(undone.layers.map(item => item.rect), setup.rects)
    await page.evaluate(() => {
      globalThis.artboarding!.actions.redo()
      globalThis.artboarding!.actions.redo()
    })
    const redone = await state()
    assert.equal(redone.ingredient.assetId, turned.ingredient.assetId)
    // Choosing 0° and no flip returns the very original image.
    await openMenu()
    await page.select('[data-testid="collection-rotation"]', '0')
    await page.waitForFunction(() => globalThis.artboarding!.projectStore.state.ingredients[0].rotation === undefined)
    await page.select('[data-testid="collection-flip"]', 'none')
    await page.waitForFunction(() => globalThis.artboarding!.projectStore.state.ingredients[0].sourceAssetId === undefined)
    const restored = await state()
    assert.equal(restored.ingredient.assetId, setup.sourceAssetId)
    assert.ok(restored.layers.every(item => item.assetId === setup.sourceAssetId))
    assert.deepEqual(restored.layers.map(item => item.rect), setup.rects)
    // The orientation survives portable projects and autosave recovery.
    await page.select('[data-testid="collection-rotation"]', '270')
    await page.waitForFunction(() => globalThis.artboarding!.projectStore.state.ingredients[0].rotation === 270)
    await closeMenu()
    const reopened = await page.evaluate(async () => {
      const h = globalThis.artboarding!
      await h.openPortableProject(new Blob([await h.serializeProject()], {type: 'application/json'}))
      await h.flushAutosave()
      const ingredient = h.projectStore.state.ingredients[0]
      return {
        rotation: ingredient.rotation,
        source: Boolean(ingredient.sourceAssetId && h.assets.has(ingredient.sourceAssetId)),
        synced: h.projectStore.state.layers.every(layer => layer.assetId === ingredient.assetId),
      }
    })
    assert.deepEqual(reopened, {
      rotation: 270,
      source: true,
      synced: true,
    })
    await page.reload({waitUntil: 'networkidle0'})
    await ready(page)
    const recovered = await page.evaluate(() => {
      const h = globalThis.artboarding!
      const ingredient = h.projectStore.state.ingredients[0]
      return {
        rotation: ingredient.rotation,
        width: h.assets.require(ingredient.assetId).width,
        original: h.assets.require(ingredient.sourceAssetId!).width,
      }
    })
    assert.deepEqual(recovered, {
      rotation: 270,
      width: 4,
      original: 6,
    })
    // Back to 0° after recovery, the original pixels are shown again.
    await openMenu()
    await page.select('[data-testid="collection-rotation"]', '0')
    await page.waitForFunction(() => globalThis.artboarding!.projectStore.state.ingredients[0].sourceAssetId === undefined)
    assert.equal(await page.evaluate(() => {
      const h = globalThis.artboarding!
      return h.assets.require(h.projectStore.state.ingredients[0].assetId).width
    }), 6)
    await closeMenu()
  })
  await check('Invalid portable imports leave the current workspace untouched', async () => {
    const result = await page.evaluate(async () => {
      const h = globalThis.artboarding!
      const before = h.projectStore.state
      try {
        await h.openPortableProject(new Blob([JSON.stringify({
          format: 'artboarding',
          version: 1,
          document: {layers: [{id: 'bad'}]},
          assets: [],
        })]))
        return false
      } catch {
        return before === h.projectStore.state
      }
    })
    assert.equal(result, true)
  })
  await check('Demo mode, dark/light themes and responsive viewport controls', async () => {
    await page.evaluate(async () => {
      const h = globalThis.artboarding!
      await h.newProject()
      h.editorStore.set({
        demoMode: true,
        prompt: 'A moonlit mountain observatory above a sea of clouds',
      })
      await h.generate()
      h.actions.fitViewToFrame()
    })
    const requestsBefore = requests.length
    assert.equal(await page.evaluate(() => globalThis.artboarding!.projectStore.state.layers[0].evidence?.demo), true)
    for (const [name, width, height, theme] of [['desktop-dark', 1600, 1000, 'dark'], ['desktop-light', 1600, 1000, 'light'], ['tablet-dark', 768, 820, 'dark'], ['tile-dark', 432, 600, 'dark'], ['mobile-dark', 390, 844, 'dark']] as const) {
      await page.setViewport({
        width,
        height,
      })
      // Crossing the stacking breakpoint remounts the panels once the media query reports its change, so a select issued earlier could hit a discarded element.
      await page.evaluate(() => new Promise(resolve => {
        requestAnimationFrame(() => requestAnimationFrame(resolve))
      }))
      await page.select('select[aria-label="Color scheme"]', theme)
      await page.evaluate(() => {
        const h = globalThis.artboarding!
        if (innerWidth <= 1000) {
          h.editorStore.set({layersPanelOpen: false})
        }
      })
      await Bun.sleep(150)
      await page.evaluate(() => globalThis.artboarding!.actions.fitViewToFrame())
      await settle()
      const layout = await page.evaluate(() => {
        const generateButton = document.querySelector('[data-testid="generate"]')!.getBoundingClientRect()
        const canvas = document.querySelector('[data-viewport]')!.getBoundingClientRect()
        return {
          buttonBottom: generateButton.bottom,
          buttonRight: generateButton.right,
          canvasHeight: canvas.height,
          scrollWidth: document.body.scrollWidth,
          width: innerWidth,
          height: innerHeight,
          theme: document.documentElement.hasAttribute('data-light') ? 'light' : 'dark',
        }
      })
      assert.equal(layout.theme, theme)
      assert.ok(layout.buttonRight <= width + 1)
      assert.ok(layout.buttonBottom <= height)
      assert.ok(layout.canvasHeight >= 150)
      assert.ok(layout.scrollWidth <= width + 1)
      const editorBounds = await page.$eval('[data-drop-target="editor"]', node => node.getBoundingClientRect().toJSON() as DOMRect)
      const monacoBounds = await page.$eval('.monaco-editor', node => node.getBoundingClientRect().toJSON() as DOMRect)
      assert.ok(layout.buttonBottom <= editorBounds.bottom + 1, 'Generate must remain inside its pane')
      assert.ok(monacoBounds.height >= 50, 'Monaco must remain editable')
      await page.screenshot({path: `out/test/screenshots/${name}.png`})
    }
    assert.equal(requests.length, requestsBefore)
  })
  await check('A project with more images than React allows nested updates restores and reopens', async () => {
    const count = 64
    await page.evaluate(async imageCount => {
      const h = globalThis.artboarding!
      await h.newProject()
      const files = await Promise.all(Array.from({length: imageCount}, async (_, index) => {
        const canvas = new OffscreenCanvas(24, 16)
        const context = canvas.getContext('2d')!
        context.fillStyle = `hsl(${index * 360 / imageCount} 80% 50%)`
        context.fillRect(0, 0, 24, 16)
        return new File([await canvas.convertToBlob({type: 'image/png'})], `image ${index}.png`, {type: 'image/png'})
      }))
      await h.actions.importLayers(files)
      await h.flushAutosave()
    }, count)
    const restored = () => page.evaluate(() => {
      const h = globalThis.artboarding!
      return {
        paused: h.persistenceStore.state.paused,
        error: h.persistenceStore.state.error,
        layers: h.projectStore.state.layers.length,
        ingredients: h.projectStore.state.ingredients.length,
        tiles: document.querySelectorAll('[data-testid="ingredient"]').length,
      }
    })
    const expected = {
      paused: false,
      error: '',
      layers: count,
      ingredients: count,
      tiles: count,
    }
    await page.reload({waitUntil: 'networkidle0'})
    await ready(page)
    await settle()
    assert.deepEqual(await restored(), expected, 'Autosave restores every image')
    await page.evaluate(async () => {
      const h = globalThis.artboarding!
      await h.openPortableProject(new Blob([await h.serializeProject()], {type: 'application/json'}))
    })
    await settle()
    assert.deepEqual(await restored(), expected, 'A portable project with as many images opens')
  })
  await check('Explicit New project remains empty after reload', async () => {
    await page.setViewport({
      width: 1600,
      height: 1000,
    })
    await Bun.sleep(200)
    await ready(page)
    await settle()
    const savedBefore = await page.evaluate(() => globalThis.artboarding!.persistenceStore.state.lastSavedAt)
    await button('New')
    await page.waitForSelector('dialog[open]')
    await button('Start new project')
    // The empty project has to be stored before the reload, or the reload may cut its write short.
    await page.waitForFunction(previous => {
      const h = globalThis.artboarding!
      return h.projectStore.state.layers.length === 0 && !h.persistenceStore.state.saving && h.persistenceStore.state.lastSavedAt > previous
    }, {}, savedBefore)
    await page.reload({waitUntil: 'networkidle0'})
    await ready(page)
    const result = await page.evaluate(() => ({
      layers: globalThis.artboarding!.projectStore.state.layers.length,
      references: globalThis.artboarding!.projectStore.state.ingredients.length,
      prompt: globalThis.artboarding!.editorStore.state.prompt,
    }))
    assert.deepEqual(result, {
      layers: 0,
      references: 0,
      prompt: '',
    })
  })
  await check('Failed recovery cannot overwrite saved data until an explicit reset', async () => {
    await page.evaluate(async () => {
      const h = globalThis.artboarding!
      await h.flushAutosave()
      const db = await new Promise<IDBDatabase>((resolve, reject) => {
        const request = indexedDB.open('artboarding', 1)
        request.onsuccess = () => resolve(request.result)
        request.addEventListener('error', () => reject(request.error))
      })
      try {
        await new Promise<void>((resolve, reject) => {
          const tx = db.transaction('state', 'readwrite')
          const store = tx.objectStore('state')
          const read = store.get('project')
          read.onsuccess = () => {
            const saved = read.result as {
              document: {layers: Array<{id: string}>}
              savedAt: number
            }
            saved.savedAt = 123_456_789
            saved.document.layers = [{id: 'broken-recovery-record'}]
            store.put(saved, 'project')
          }
          tx.oncomplete = () => resolve()
          tx.addEventListener('error', () => reject(tx.error))
        })
      } finally {
        db.close()
      }
    })
    await page.reload({waitUntil: 'networkidle0'})
    await ready(page)
    assert.equal(await page.evaluate(() => globalThis.artboarding!.persistenceStore.state.paused), true)
    const preserved = await page.evaluate(async () => {
      const h = globalThis.artboarding!
      h.editorStore.set({prompt: 'Temporary workspace while recovery is paused'})
      await h.flushAutosave()
      const db = await new Promise<IDBDatabase>((resolve, reject) => {
        const request = indexedDB.open('artboarding', 1)
        request.onsuccess = () => resolve(request.result)
        request.addEventListener('error', () => reject(request.error))
      })
      try {
        return await new Promise<boolean>((resolve, reject) => {
          const read = db.transaction('state').objectStore('state').get('project')
          read.onsuccess = () => {
            const saved = read.result as {
              document: {layers: Array<{id: string}>}
              savedAt: number
            }
            resolve(saved.savedAt === 123_456_789 && saved.document.layers[0].id === 'broken-recovery-record')
          }
          read.addEventListener('error', () => reject(read.error))
        })
      } finally {
        db.close()
      }
    })
    assert.equal(preserved, true)
    await button('New')
    await page.waitForSelector('dialog[open]')
    await button('Start new project')
    await page.waitForFunction(() => globalThis.artboarding?.persistenceStore.state.paused === false)
    await page.reload({waitUntil: 'networkidle0'})
    await ready(page)
    assert.equal(await page.evaluate(() => globalThis.artboarding!.projectStore.state.layers.length), 0)
  })
  await check('Resolution and quality default to the highest tiers and follow their model across switches and reloads', async () => {
    await using context = await browser.createBrowserContext()
    const target = await context.newPage()
    await wire(target)
    const nano = 'google/gemini-nano-banana-3'
    const sunburst = 'openai/gpt-image-2.6-sunburst'
    const muse = 'muse-image-2.0'
    const url = `${appOrigin}/?debug=true&ai_endpoint=https://example.invalid&models=${nano},${sunburst},${muse}`
    const selectModel = (id: string) => target.select('[data-testid="model-select"]', id)
    const settings = () => target.evaluate(() => {
      const {modelId, resolution, quality} = globalThis.artboarding!.editorStore.state
      return [modelId, resolution, quality]
    })
    await target.goto(url, {waitUntil: 'networkidle0'})
    await ready(target)
    assert.deepEqual(await settings(), [nano, '8K', 'high'])
    // CLIProxyAPI drops a background, so ai_endpoint offers none.
    assert.equal(await target.$('select[aria-label="Background"]'), null)
    assert.equal(await target.evaluate(() => globalThis.artboarding!.editorStore.state.background), '')
    await target.select('select[aria-label="Resolution"]', '1K')
    await target.select('select[aria-label="Quality"]', 'minimal')
    await selectModel(sunburst)
    assert.deepEqual(await settings(), [sunburst, '4K', 'max'])
    // Leave IndexedDB one change behind, as it can be on an immediate reload.
    await target.evaluate(async () => {
      const h = globalThis.artboarding!
      await h.flushAutosave()
      h.persistenceStore.set({paused: true})
    })
    await target.select('select[aria-label="Resolution"]', '2K')
    await target.select('select[aria-label="Quality"]', 'auto')
    await selectModel(nano)
    assert.deepEqual(await settings(), [nano, '1K', 'minimal'])
    await selectModel(sunburst)
    await target.reload({waitUntil: 'networkidle0'})
    await ready(target)
    assert.deepEqual(await settings(), [sunburst, '2K', 'auto'])
    // Muse Image 2.0 has neither control, but its reference limit comes from its traits.
    await selectModel(muse)
    assert.deepEqual(await settings(), [muse, '', ''])
    assert.match(await target.$eval('[data-testid="model-select"]', node => (node as HTMLSelectElement).title), /up to 10 reference images/)
    await selectModel(nano)
    assert.deepEqual(await settings(), [nano, '1K', 'minimal'])
    await target.goto(`${url}&model=${sunburst}&quality=low`, {waitUntil: 'networkidle0'})
    await ready(target)
    assert.deepEqual(await settings(), [sunburst, '2K', 'low'])
    await selectModel(nano)
    assert.deepEqual(await settings(), [nano, '1K', 'minimal'])
  })
  await check('?openrouter_host sends discovery and generations to another host, and ?openrouter_key=false sends no key', async () => {
    const generateThrough = async (query: string) => {
      const target = await browser.newPage()
      await wire(target)
      // Discovery already runs while the page loads.
      const before = proxyRequests.length
      try {
        await target.goto(`${appOrigin}/?debug=true&${query}`, {waitUntil: 'networkidle0'})
        await ready(target)
        // generate() resolves once the request has settled.
        const failures = await target.evaluate(async () => {
          const h = globalThis.artboarding!
          h.editorStore.set({
            demoMode: false,
            prompt: 'A lighthouse on a cliff',
          })
          await h.generate()
          return h.editorStore.state.jobs.map(job => job.error ?? job.status)
        })
        assert.deepEqual(failures, [])
        const trigger = await target.$eval('button[popovertarget^="api-key"]', node => node.textContent.trim())
        const placeholder = await target.$eval('input[type="password"]', node => ({
          disabled: node.disabled,
          placeholder: node.placeholder,
        }))
        return {
          trigger,
          ...placeholder,
          sent: proxyRequests.slice(before),
        }
      } finally {
        await target.close()
      }
    }
    const requestsBefore = requests.length
    const hostless = await generateThrough(`openrouter_host=${proxyHost}&openrouter_key=false`)
    assert.equal(hostless.trigger, 'Host key')
    assert.deepEqual([hostless.disabled, hostless.placeholder], [true, `Added by ${proxyHost}`])
    assert.ok(hostless.sent.some(item => item.path === '/api/v1/images/models'), 'Discovery must ask the proxy too')
    const keylessGeneration = hostless.sent.find(item => item.path === '/api/v1/images')
    assert.ok(keylessGeneration, 'The generation must go to the proxy')
    assert.equal(keylessGeneration.authorization, undefined)
    const keyed = await generateThrough(`openrouter_host=https://${proxyHost}/api/v1&openrouter_key=${testKey}`)
    assert.equal(keyed.trigger, 'Session key')
    assert.equal(keyed.disabled, false)
    assert.equal(keyed.sent.find(item => item.path === '/api/v1/images')?.authorization, `Bearer ${testKey}`)
    assert.equal(requests.length, requestsBefore, 'Nothing goes to OpenRouter itself while another host is set')
  })
  await check('Large 4K answers land, and input images a model cannot take as they are are recoded within its limits', async () => {
    // 4096×4096 px take 67 mb as an uncompressed PNG, beyond both the former 40 mb decoding limit and, in base64, the former 64 mb answer limit. Such an answer is too large for request interception, so a local OpenRouter stand-in serves it.
    const large = createUncompressedPng(4096, 4096)
    assert.ok(large.length > 64_000_000)
    let answer = output(large)
    const received: Array<ImageRequest> = []
    const host = Bun.serve({
      port: 0,
      async fetch(request) {
        const {pathname} = new URL(request.url)
        if (request.method === 'OPTIONS') {
          return new Response(null, {
            status: 204,
            headers: cors,
          })
        }
        if (pathname === '/api/v1/images/models') {
          return Response.json(catalog, {headers: cors})
        }
        if (pathname !== '/api/v1/images') {
          return new Response(null, {
            status: 404,
            headers: cors,
          })
        }
        received.push(await request.json() as ImageRequest)
        return new Response(answer, {headers: {
          ...cors,
          'Content-Type': 'application/json',
        }})
      },
    })
    try {
      await using context = await browser.createBrowserContext()
      const target = await context.newPage()
      await wire(target)
      await target.goto(`${appOrigin}/?debug=true&openrouter_host=http://127.0.0.1:${host.port}&openrouter_key=${testKey}`, {waitUntil: 'networkidle0'})
      await ready(target)
      const landed = await target.evaluate(async () => {
        const h = globalThis.artboarding!
        h.editorStore.set({
          demoMode: false,
          prompt: 'A detailed mural',
        })
        await h.generate()
        const layer = h.projectStore.state.layers.at(-1)
        const asset = layer ? h.assets.get(layer.assetId) : undefined
        return {
          errors: h.editorStore.state.jobs.map(job => job.error ?? job.status),
          width: asset?.width ?? 0,
          height: asset?.height ?? 0,
          size: asset?.blob.size ?? 0,
        }
      })
      assert.deepEqual(landed.errors, [])
      assert.deepEqual([landed.width, landed.height, landed.size], [4096, 4096, large.length], 'The answer keeps its very bytes')
      answer = output()
      const rotated = await Bun.file('test/fixtures/rotated.jpg').bytes()
      const coerced = await target.evaluate(async (rotatedBase64: string) => {
        const h = globalThis.artboarding!
        const describe = async (blob: Blob) => {
          const bitmap = await createImageBitmap(blob)
          const canvas = new OffscreenCanvas(bitmap.width, bitmap.height)
          const drawing = canvas.getContext('2d')!
          drawing.drawImage(bitmap, 0, 0)
          const pixel = (x: number, y: number) => [...drawing.getImageData(x, y, 1, 1).data]
          return {
            type: blob.type,
            size: blob.size,
            width: bitmap.width,
            height: bitmap.height,
            top: pixel(0, 0),
            bottom: pixel(0, bitmap.height - 1),
          }
        }
        const draw = async (width: number, height: number, noisy = false) => {
          const canvas = new OffscreenCanvas(width, height)
          const drawing = canvas.getContext('2d')!
          const image = drawing.createImageData(width, height)
          if (noisy) {
            // getRandomValues fills at most 65,536 bytes at once.
            for (let offset = 0; offset < image.data.length; offset += 65_536) {
              crypto.getRandomValues(image.data.subarray(offset, offset + 65_536))
            }
          }
          for (let offset = 3; offset < image.data.length; offset += 4) {
            image.data[offset] = 255
          }
          drawing.putImageData(image, 0, 0)
          return h.assets.add(await canvas.convertToBlob({type: 'image/png'}))
        }
        const upright = await h.assets.add(new Blob([Uint8Array.fromBase64(rotatedBase64)], {type: 'image/jpeg'}))
        const noise = await draw(1024, 768, true)
        const small = await draw(100, 50)
        const [rotatedSent, smallKept] = await h.encodeUpstreamImages([upright, small], h.defaultInputLimits)
        const [noiseSent] = await h.encodeUpstreamImages([noise], {
          ...h.defaultInputLimits,
          totalBytes: 400_000,
        })
        const [smallEnlarged] = await h.encodeUpstreamImages([small], {
          ...h.defaultInputLimits,
          minEdge: 256,
        })
        // A reference to the rotated JPEG reaches the model upright, while the collection keeps the original.
        const [ingredient] = await h.actions.addIngredients([new File([Uint8Array.fromBase64(rotatedBase64)], 'Rotated.jpg', {type: 'image/jpeg'})])
        h.editorStore.set({prompt: `Paint ![${ingredient.index}] as a mural`})
        await h.generate()
        return {
          upright: [upright.width, upright.height],
          rotated: await describe(rotatedSent),
          smallKept: smallKept === small.blob,
          noise: {
            source: noise.blob.size,
            ...await describe(noiseSent),
          },
          enlarged: await describe(smallEnlarged),
          errors: h.editorStore.state.jobs.map(job => job.error ?? job.status),
          evidence: h.projectStore.state.layers.at(-1)?.evidence?.referenceAssetIds,
          ingredientAsset: ingredient.assetId,
          ingredientType: h.assets.get(ingredient.assetId)?.blob.type,
        }
      }, rotated.toBase64())
      // The JPEG is stored 4×2 px with red on the left; turned upright, red is on top.
      assert.deepEqual(coerced.upright, [2, 4])
      assert.deepEqual([coerced.rotated.type, coerced.rotated.width, coerced.rotated.height], ['image/webp', 2, 4])
      assert.ok(coerced.rotated.top[0] > coerced.rotated.top[2] && coerced.rotated.bottom[2] > coerced.rotated.bottom[0], 'The recoded image is upright')
      assert.equal(coerced.smallKept, true, 'An image the model takes keeps its very bytes')
      assert.ok(coerced.noise.source > 400_000)
      assert.equal(coerced.noise.type, 'image/webp')
      assert.ok(coerced.noise.size <= 400_000, 'A recoded image fits its share of the request')
      assert.ok(coerced.noise.width < 1024 && Math.abs(coerced.noise.width / coerced.noise.height - 4 / 3) < 0.01, 'It only shrinks as far as needed, keeping its shape')
      assert.deepEqual([coerced.enlarged.type, coerced.enlarged.width, coerced.enlarged.height], ['image/webp', 512, 256])
      assert.deepEqual(coerced.errors, [])
      assert.equal(coerced.ingredientType, 'image/jpeg', 'The collection keeps the original JPEG')
      assert.deepEqual(coerced.evidence, [coerced.ingredientAsset], 'The capture names the collection image, not its recoded copy')
      // The canvas inside the frame comes first, the reference second.
      const sent = received.at(-1)!.input_references.map(item => item.image_url.url.slice(0, 23))
      assert.deepEqual(sent, ['data:image/webp;base64,', 'data:image/webp;base64,'], 'The model receives the lossless canvas capture and the upright recoding')
    } finally {
      await host.stop(true)
    }
  })
  assert.deepEqual(errors, [], 'No unexpected browser JavaScript errors are allowed.')
  console.log(`Browser checks: ${checks.length} passed. All provider responses were deterministic mocks; no billable calls were made.`)
} finally {
  await release()
  await Bun.write(development ? 'out/test/browser-development-results.json' : 'out/test/browser-results.json', JSON.stringify({
    development,
    checks,
    errors,
    mockedGenerationRequests: requests.length,
    billableRequests: 0,
  }, null, 2))
  await browser.close()
  await server.close()
}
