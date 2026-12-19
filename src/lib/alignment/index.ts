import type {AlignmentResult, GrayImage} from './align.ts'
import type {AlignmentRequest} from './worker.ts'

import {createCanvas, fitWithin, getContext} from '#src/lib/image.ts'

import {WorkerClient} from '../WorkerClient.ts'
import {decideAlignment, toGray} from './align.ts'

const analysisSide = 128
const worker = new WorkerClient<AlignmentRequest, AlignmentResult>(() => new Worker(new URL('worker.ts', import.meta.url), {
  type: 'module',
  name: 'alignment',
}))

type AnalysisSource = CanvasImageSource & {
  height: number
  width: number
}
const toAnalysisImage = (source: AnalysisSource, aspect: number): GrayImage => {
  const size = fitWithin({
    width: analysisSide * aspect,
    height: analysisSide,
  }, analysisSide)
  const canvas = createCanvas(size.width, size.height)
  const context = getContext(canvas)
  context.drawImage(source, 0, 0, canvas.width, canvas.height)
  const {data} = context.getImageData(0, 0, canvas.width, canvas.height)
  return toGray(data, canvas.width, canvas.height)
}

type RegistrationResult = AlignmentResult & {
  applied: boolean
  reason: string
}

/**
 * Registers a generated image against the canvas input it was generated from.
 * Both are analyzed with the frame aspect ratio, which is how the generated layer is placed.
 */
export const registerOutput = async (input: AnalysisSource, output: AnalysisSource, aspect: number): Promise<RegistrationResult> => {
  const request: AlignmentRequest = {
    input: toAnalysisImage(input, aspect),
    output: toAnalysisImage(output, aspect),
  }
  const result = await worker.run(request, [request.input.data.buffer, request.output.data.buffer])
  const decision = decideAlignment(result)
  return {
    ...result,
    applied: decision.apply,
    reason: decision.reason,
  }
}
