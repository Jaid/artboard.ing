type Request<Input> = {
  id: number
  input: Input
}
type Reply<Result> = {id: number} & ({error: string} | {result: Result})

export const workerHandler = <Input>(run: (input: Input) => unknown) => ({data}: MessageEvent<Request<Input>>) => {
  const {id, input} = data
  Promise.try(run, input).then(result => postMessage({
    id,
    result,
  } satisfies Reply<unknown>)).catch((error: unknown) => postMessage({
    id,
    error: String(error),
  } satisfies Reply<unknown>))
}

/** A worker can finish concurrent calls out of order. Fatal errors reject all pending calls and the next call starts a fresh worker. */
export class WorkerClient<Input, Result> {
  #nextId = 0
  readonly #pending = new Map<number, PromiseWithResolvers<Result>>
  #worker?: Worker

  constructor(private readonly create: () => Worker) {}

  async run(input: Input, transfer: Array<Transferable> = []) {
    this.#worker ??= this.#start()
    const id = this.#nextId++
    const request = Promise.withResolvers<Result>()
    this.#pending.set(id, request)
    try {
      this.#worker.postMessage({
        id,
        input,
      } satisfies Request<Input>, transfer)
      return await request.promise
    } finally {
      this.#pending.delete(id)
    }
  }

  #start() {
    const worker = this.create()
    worker.addEventListener('message', ({data}: MessageEvent<Reply<Result>>) => {
      const request = this.#pending.get(data.id)
      if ('error' in data) {
        request?.reject(new Error(data.error))
      } else {
        request?.resolve(data.result)
      }
    })
    const fail = (event: Event) => {
      if (worker !== this.#worker) {
        return
      }
      this.#worker = undefined
      worker.terminate()
      const error = new Error(event instanceof ErrorEvent && event.message || 'Image worker failed.')
      for (const request of this.#pending.values()) {
        request.reject(error)
      }
    }
    worker.addEventListener('error', fail)
    worker.addEventListener('messageerror', fail)
    return worker
  }
}
