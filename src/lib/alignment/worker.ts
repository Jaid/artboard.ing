import type {GrayImage} from './align.ts'

import {workerHandler} from '../WorkerClient.ts'
import {align} from './align.ts'

export type AlignmentRequest = {
  input: GrayImage
  output: GrayImage
}

addEventListener('message', workerHandler(({input, output}: AlignmentRequest) => align(input, output)))
