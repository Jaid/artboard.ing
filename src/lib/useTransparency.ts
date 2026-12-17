import {useEffect, useSyncExternalStore} from 'react'

import {peekTransparency, requestTransparency, subscribeTransparency} from './transparency/index.ts'

/** whether an image has transparent pixels; false until its detection has settled, then known at once whenever it is shown again */
export function useTransparency(blob: Blob | undefined) {
  useEffect(() => {
    if (blob) {
      requestTransparency(blob)
    }
  }, [blob])
  return useSyncExternalStore(subscribeTransparency, () => (blob ? peekTransparency(blob) ?? false : false))
}
