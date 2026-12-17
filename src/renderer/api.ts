import { Channel, invoke } from '@tauri-apps/api/core'
import { listen } from '@tauri-apps/api/event'
import { getCurrentWindow } from '@tauri-apps/api/window'
import { toast } from './store/toastStore'
import { flushNow } from './store/dirtyScheduler'
import type { AppSettings, CustomTheme, ResolvedShell, ShellAvailability, SshTarget, SshProfileDraft, RawStats, SshAuthRequest, SshHostkeyRequest } from '../shared/settingsTypes'
import type { MetricSample, FirstTerminalEntry, MetricsSnapshot } from '../shared/metricsTypes'
import type { PersistedState } from '../shared/stateTypes'
import type { IWindowsPty } from '@xterm/xterm'
import { parseAgentSnapshot, parseAgentUpdate, type AgentUpdate } from '../shared/agentTypes'
import { parseWindowMaterial, type WindowMaterialRequest } from '../shared/windowMaterial'
import { parseDesktopActivation, type AttentionNotice } from '../shared/desktopNotifications'
import { parseCommandSnapshot } from '../shared/commandTypes'
import { parseProgramBatch, type ProgramBatch } from '../shared/programTypes'
import type { SessionHistorySnapshot, SessionHistoryTurnDetail } from '../shared/sessionHistoryTypes'

const appWindow = getCurrentWindow()
let closing = false

async function windowClose() {
  if (closing) return
  closing = true
  try {
    try {
      await flushNow()
    } catch {
      if (!window.confirm('Patty could not save your workspace. Close without saving? Cancel to keep working and retry.')) return
    }
    await appWindow.destroy()
  } catch {
    toast('Could not close the window. Please try again.')
  } finally {
    closing = false
  }
}

export function installWindowCloseGuard() {
  return appWindow.onCloseRequested(event => {
    event.preventDefault()
    return windowClose()
  })
}

type Unsubscribe = () => void


const asyncUnsub = (registration: Promise<Unsubscribe>): Unsubscribe => {
  return () => {
    void registration.then((unlisten) => unlisten(), () => undefined)
  }
}


                
export interface ListenerHandle {
  ready: Promise<void>
  unsubscribe: Unsubscribe
}

const listenHandle = (registration: Promise<Unsubscribe>): ListenerHandle => ({
  ready: registration.then(() => undefined),
  unsubscribe: asyncUnsub(registration)
})

export type LocalPtyMessage =
  | { kind: 'data'; sequence: number; text: string }
  | { kind: 'exit'; code: number }

interface LocalPtyRequest {
  id: string
  cwd?: string
  shell?: string
  cols: number
  rows: number
}

export interface PtyResult {
  pid: number
  success: boolean
  error?: string
  windowsPty?: IWindowsPty
  resolvedShell?: ResolvedShell
}

const pendingLocalStarts = new Map<string, Promise<PtyResult>>()

function openLocalSession(request: LocalPtyRequest, receive: (message: LocalPtyMessage) => void) {
  const connection = crypto.randomUUID()
  let disposed = false
  let through = 0
  let ackScheduled = false
  const previous = pendingLocalStarts.get(request.id)
  const ready = Promise.resolve(previous).catch(() => undefined).then(() => {
    if (disposed) return { success: false, pid: 0 }
    const output = new Channel<LocalPtyMessage>((message) => {
      if (!disposed) receive(message)
    })
    return invoke<PtyResult>('create_local_pty', { ...request, connection, output })
  })
  pendingLocalStarts.set(request.id, ready)
  const clearPending = () => {
    if (pendingLocalStarts.get(request.id) === ready) pendingLocalStarts.delete(request.id)
  }
  void ready.then(clearPending, clearPending)
  return {
    ready,
    acknowledge: (sequence: number) => {
      if (disposed || sequence <= through) return
      through = sequence
      if (ackScheduled) return
      ackScheduled = true
      queueMicrotask(() => {
        ackScheduled = false
        if (!disposed) void invoke('acknowledge_local_pty', { connection, through }).catch(() => undefined)
      })
    },
    dispose: () => {
      if (disposed) return
      disposed = true
      void ready.then((result) => {
        if (result.success) return invoke('disconnect_local_pty', { connection })
      }).catch(() => undefined)
    },
  }
}

export const terminalAPI = {
  onProgramUpdate: (callback: (batch: ProgramBatch) => void): ListenerHandle =>
    listenHandle(listen<unknown>('pty:program', event => {
      const batch = parseProgramBatch(event.payload)
      if (batch) callback(batch)
    })),
  programStateSnapshot: async () => {
    const batch = parseProgramBatch(await invoke<unknown>('program_state_snapshot'))
    if (!batch) throw new Error('Invalid program state snapshot')
    return batch
  },
  commandStateSnapshot: async (id: string) => {
    const value = await invoke<unknown>('command_state_snapshot', { id })
    if (value === null) return null
    const result = parseCommandSnapshot(value)
    if (!result) throw new Error('Invalid command state snapshot')
    return result
  },
  notifyAttention: (notice: AttentionNotice) => invoke<boolean>('notify_attention', { notice }),
  dismissDesktopNotification: (paneId: string) => invoke<void>('dismiss_desktop_notification', { paneId }),
  testDesktopNotification: (paneId: string | null) => invoke<boolean>('test_desktop_notification', { paneId }),
  onDesktopActivation: (callback: () => void): ListenerHandle => listenHandle(listen('desktop:activation', callback)),
  takeDesktopActivation: async () => parseDesktopActivation(await invoke<unknown>('take_desktop_activation')),
  onDirectoryRequest: (callback: () => void): ListenerHandle => listenHandle(listen('desktop:open-directory', callback)),
  takeDirectoryRequests: () => invoke<Array<string | null>>('take_directory_requests'),
  openLocalSession,

  createSshSession: (id: string, cols: number, rows: number, ssh: SshTarget) =>
    invoke<PtyResult>('create_pty', { id, cols, rows, ssh }),

  write: (id: string, data: string) => {
    void invoke('write_pty', { id, data })
  },

  resize: (id: string, cols: number, rows: number) => invoke<void>('resize_pty', { id, cols, rows }),

  kill: async (id: string) => {
    await pendingLocalStarts.get(id)?.catch(() => undefined)
    return invoke<{ success: boolean; error?: string }>('kill_pty', { id })
  },

  onData: (id: string, callback: (data: string) => void): ListenerHandle =>
    listenHandle(listen<string>(`pty:data:${id}`, (event) => callback(event.payload))),

  onExit: (id: string, callback: (exitCode: number) => void): ListenerHandle =>
    listenHandle(listen<number>(`pty:exit:${id}`, (event) => callback(event.payload))),


  onAgentUpdate: (callback: (update: AgentUpdate) => void): ListenerHandle =>
    listenHandle(
      listen<unknown>('pty:agent', (event) => {
        const update = parseAgentUpdate(event.payload)
        if (update) callback(update)
      })
    ),


  agentStateSnapshot: async () => {
    const snapshot = parseAgentSnapshot(await invoke<unknown>('agent_state_snapshot'))
    if (!snapshot) throw new Error('Invalid agent state snapshot')
    return snapshot
  },
  hookServerStatus: () => invoke<{ available: boolean }>('hook_server_status'),
  sessionHistorySnapshot: (paneId: string) =>
    invoke<SessionHistorySnapshot>('session_history_snapshot', { paneId }),
  sessionHistoryTurn: (paneId: string, entryId: string) =>
    invoke<SessionHistoryTurnDetail>('session_history_turn', { paneId, entryId }),


  windowMinimize: () => void appWindow.minimize(),
  windowSetMaterial: async (request: WindowMaterialRequest) => parseWindowMaterial(await invoke<unknown>('window_set_material', { request })),
  windowMaximize: () => void appWindow.toggleMaximize(),
  windowClose,

  onMaximizeChange: (callback: (maximized: boolean) => void): Unsubscribe =>
    asyncUnsub(
      appWindow.onResized(() => {
        void appWindow.isMaximized().then(callback)
      })
    ),


  shellAvailability: () => invoke<ShellAvailability>('shell_availability'),
  sshConfigImport: () =>
    invoke<{ success: boolean; profiles: SshProfileDraft[]; skipped?: string[]; error?: string }>('ssh_config_import'),


  sshAuthRespond: (id: string, secret: string | null, remember = false) => {
    void invoke('ssh_auth_respond', { id, secret, remember })
  },
  sshHostkeyRespond: (id: string, trust: boolean) => {
    void invoke('ssh_hostkey_respond', { id, trust })
  },
  onSshAuth: (callback: (id: string, info: SshAuthRequest) => void): Unsubscribe =>
    asyncUnsub(
      listen<[string, SshAuthRequest]>('ssh:auth', (event) =>
        callback(event.payload[0], event.payload[1])
      )
    ),
  onSshHostkey: (callback: (id: string, info: SshHostkeyRequest) => void): Unsubscribe =>
    asyncUnsub(
      listen<[string, SshHostkeyRequest]>('ssh:hostkey', (event) =>
        callback(event.payload[0], event.payload[1])
      )
    ),


  sshMetricsStart: (id: string) => {
    void invoke('ssh_metrics_start', { id })
  },
  sshMetricsStop: (id: string) => {
    void invoke('ssh_metrics_stop', { id })
  },
  onSshMetrics: (id: string, callback: (raw: RawStats | { stale: true }) => void): Unsubscribe =>
    asyncUnsub(
      listen<RawStats | { stale: true }>(`ssh:metrics:${id}`, (event) => callback(event.payload))
    ),


  getFonts: () => invoke<string[]>('get_fonts'),


  themeExport: (theme: CustomTheme) =>
    invoke<{ success: boolean; error?: string }>('theme_export', { theme }),
  themeImport: () =>
    invoke<{ success: boolean; theme?: CustomTheme; error?: string }>('theme_import'),


  selectDirectory: () => invoke<{ canceled: boolean; directory: string | null }>('select_directory'),


  settingsGetAll: () => invoke<AppSettings>('settings_get_all'),
  settingsSet: <K extends keyof AppSettings>(key: K, value: AppSettings[K]) =>
    invoke<AppSettings>('settings_set', { key, value }),


  stateLoad: () => invoke<PersistedState>('state_load'),
  stateSave: (state: PersistedState) => invoke<void>('state_save', { state }),


  perfEnabled: import.meta.env.VITE_PATTY_PERF === '1',


  metricsHistory: () => invoke<MetricsSnapshot>('metrics_history'),
  onMetricsTick: (callback: (sample: MetricSample) => void): Unsubscribe =>
    asyncUnsub(listen<MetricSample>('metrics:tick', (event) => callback(event.payload))),
  metricsRecordFirstTerminal: (entry: FirstTerminalEntry) =>
    invoke<{ success: boolean }>('metrics_record_first_terminal', { entry }),
  metricsSetSampling: (enabled: boolean) => {
    void invoke('metrics_set_sampling', { enabled })
  }
}

window.terminalAPI = terminalAPI

export type TerminalAPI = typeof terminalAPI
