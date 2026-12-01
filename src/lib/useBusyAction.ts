import {useState} from 'react'

import {notifyError} from './notices.ts'

export const useBusyAction = () => {
  const [busy, setBusy] = useState(false)
  const run = (action: () => Promise<unknown>) => {
    setBusy(true)
    Promise.try(action).finally(() => setBusy(false)).catch(notifyError)
  }
  return {
    busy,
    run,
  }
}
