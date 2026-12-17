import type {TransparencyRequest, TransparencyResponse} from './worker.ts'

import {mayHaveAlpha} from './scan.ts'

/** Blobs are immutable, so a finding never goes stale and leaves with its image. */
const findings = new WeakMap<Blob, boolean>
const detections = new WeakMap<Blob, Promise<boolean>>
const listeners = new Set<() => void>
let worker: Worker | undefined
let nextId = 0
const pending = new Map<number, PromiseWithResolvers<boolean>>
const getWorker = () => {
  if (!worker) {
    worker = new Worker(new URL('worker.ts', import.meta.url), {
      type: 'module',
      name: 'transparency',
    })
    worker.addEventListener('message', (event: MessageEvent<TransparencyResponse>) => {
      const request = pending.get(event.data.id)
      pending.delete(event.data.id)
      if (event.data.transparent === undefined) {
        request?.reject(new Error(event.data.error ?? 'Transparency detection failed'))
      } else {
        request?.resolve(event.data.transparent)
      }
    })
    worker.addEventListener('error', () => {
      for (const request of pending.values()) {
        request.reject(new Error('The transparency worker could not start.'))
      }
      pending.clear()
      worker?.terminate()
      worker = undefined
    })
  }
  return worker
}
/** Decoding and reading back every pixel of a large image would block the page, so a worker does it. */
const scan = async (blob: Blob) => {
  const request: TransparencyRequest = {
    id: nextId++,
    blob,
  }
  const resolvers = Promise.withResolvers<boolean>()
  pending.set(request.id, resolvers)
  getWorker().postMessage(request)
  return resolvers.promise
}
const settle = (blob: Blob, transparent: boolean) => {
  findings.set(blob, transparent)
  for (const listener of listeners) {
    listener()
  }
  return transparent
}

/** Starts the detection for an image unless it already runs or has settled. */
export function requestTransparency(blob: Blob) {
  if (!detections.has(blob)) {
    // An image that cannot be checked counts as opaque.
    detections.set(blob, (async () => await mayHaveAlpha(blob) && scan(blob))().then(transparent => settle(blob, transparent), () => settle(blob, false)))
  }
}

/** whether an image has at least one pixel that is not fully opaque; only images whose header allows alpha are decoded. Never rejects. */
export function detectTransparency(blob: Blob) {
  requestTransparency(blob)
  return detections.get(blob)!
}

/** the finding for an image once its detection has settled */
export const peekTransparency = (blob: Blob) => findings.get(blob)

export const subscribeTransparency = (listener: () => void) => {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}
