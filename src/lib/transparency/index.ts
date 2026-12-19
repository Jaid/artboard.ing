import {readImageHeader} from '../imageHeader.ts'
import {WorkerClient} from '../WorkerClient.ts'

const worker = new WorkerClient<Blob, boolean>(() => new Worker(new URL('worker.ts', import.meta.url), {
  type: 'module',
  name: 'transparency',
}))
const findings = new WeakMap<Blob, boolean>
const detections = new WeakMap<Blob, Promise<boolean>>
const listeners = new Set<() => void>

export const detectTransparency = (blob: Blob) => detections.getOrInsertComputed(blob, async image => {
  let transparent = false
  try {
    const header = await readImageHeader(image)
    transparent = header.mayHaveAlpha && await worker.run(image)
  } catch {
    // A failed scan hides the backdrop picker but must not prevent viewing the image.
  }
  findings.set(image, transparent)
  for (const listener of listeners) {
    listener()
  }
  return transparent
})

export const peekTransparency = (blob: Blob) => findings.get(blob)

export const subscribeTransparency = (listener: () => void) => {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}
