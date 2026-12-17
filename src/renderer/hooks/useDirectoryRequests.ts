import { useEffect, useState } from 'react'
import { focusActiveTerminal } from '../commands/useApplicationKeyboard'
import { createTerminal } from '../store/sessionLifecycle'
import { useSessionStore } from '../store/sessionStore'
import { useSettingsStore } from '../store/settingsStore'
import { toast } from '../store/toastStore'

export function useDirectoryRequests(ready: boolean, activate: () => void, modalOpen: boolean) {
  const [focusId, setFocusId] = useState<string | null>(null)

  useEffect(() => {
    if (!ready) return
    const api = window.terminalAPI
    let active = true
    let pending = Promise.resolve()
    const failed = () => {
      if (active) toast('Could not open the folder in Patty. Try again.')
    }
    const drain = () => {
      pending = pending.then(async () => {
        if (!active) return
        const directories = await api.takeDirectoryRequests()
        if (!active) return
        for (const cwd of directories) {
          if (!cwd) {
            toast('The selected folder is no longer available.')
            continue
          }
          activate()
          const shell = useSettingsStore.getState().settings.defaultShell
          setFocusId(createTerminal({ cwd, shell }))
        }
      }).catch(failed)
    }
    const listener = api.onDirectoryRequest(drain)
    void listener.ready.then(drain, failed)
    return () => {
      active = false
      listener.unsubscribe()
    }
  }, [ready, activate])

  useEffect(() => {
    if (!focusId || modalOpen) return
    if (useSessionStore.getState().activeSessionId === focusId) focusActiveTerminal()
    setFocusId(null)
  }, [focusId, modalOpen])
}
