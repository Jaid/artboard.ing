import {useSyncExternalStore} from 'react'

import {assets} from './assets.ts'

const subscribeAssets = (listener: () => void) => {
  const unsubscribeAdded = assets.subscribe(listener)
  const unsubscribeReleased = assets.subscribeRelease(() => listener())
  return () => {
    unsubscribeAdded()
    unsubscribeReleased()
  }
}

export const useAsset = (id: string | undefined) => useSyncExternalStore(subscribeAssets, () => (id ? assets.get(id) : undefined))
