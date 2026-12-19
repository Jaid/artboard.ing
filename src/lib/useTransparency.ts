import {useEffect, useSyncExternalStore} from 'react'

import {detectTransparency, peekTransparency, subscribeTransparency} from './transparency/index.ts'

/** whether an image has transparent pixels; false until its detection has settled, then known at once whenever it is shown again */
export function useTransparency(blob: Blob | undefined) {
  useEffect(() => {
    if (blob) {
      detectTransparency(blob).catch(reportError)
    }
  }, [blob])
  return useSyncExternalStore(subscribeTransparency, () => (blob ? peekTransparency(blob) ?? false : false))
}
