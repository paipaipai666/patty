import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { createRoot } from 'react-dom/client'
import { act } from 'react-dom/test-utils'
import type { TerminalSession } from '../store/sessionStore'
import type { Sidebar } from '../components/Sidebar/Sidebar'
import type { MetricsDashboard } from '../components/MetricsDashboard/MetricsDashboard'

const hoisted = vi.hoisted(() => {
  const mockAddSession = vi.fn().mockReturnValue('sess-new')
  const mockRemoveSession = vi.fn()
  const mockSetActive = vi.fn()
  const mockToggleSidebar = vi.fn()
  const mockNavigateNext = vi.fn()
  const mockNavigatePrev = vi.fn()
  const mockNavigateToIndex = vi.fn()
  const mockLoadState = vi.fn().mockResolvedValue(null)
  const mockCreateWorkspace = vi.fn()
  const mockRemoveSessionEverywhere = vi.fn()
  const mockLoadFromPersisted = vi.fn()
  const mockSettingsInit = vi.fn().mockResolvedValue(undefined)
  const mockOpenSettings = vi.fn()

  const sessions: TerminalSession[] = []
  const sessionState = {
    sessions,
    agentStates: {},
    collections: [],

    activeSessionId: null as string | null,
    sidebarVisible: true,
    sidebarWidth: 220,
    addSession: mockAddSession,
    removeSession: mockRemoveSession,
    setActive: mockSetActive,
    renameSession: vi.fn(),
    setColor: vi.fn(),
    toggleSidebar: mockToggleSidebar,
    navigateNext: mockNavigateNext,
    navigatePrev: mockNavigatePrev,
    navigateToIndex: mockNavigateToIndex,
    loadState: mockLoadState,
    addCollection: vi.fn(),
    removeCollection: vi.fn(),
    renameCollection: vi.fn(),

  }

  const wsState = {
    workspaces: [],
    activeWorkspaceId: null,
    createWorkspace: mockCreateWorkspace,
    removeSessionEverywhere: mockRemoveSessionEverywhere,
    loadFromPersisted: mockLoadFromPersisted,
    ensureVisible: vi.fn(),
    splitFocused: vi.fn(),
    closeFocused: vi.fn()
  }

  const settings = {
    theme: 'dark',
    fontFamily: 'Cascadia Code',
    fontSize: 14,
    cursorStyle: 'bar',
    cursorBlink: true,
    opacity: 1.0,
    scrollback: 5000,
    defaultShell: 'powershell',
    sidebarPosition: 'left',
    shortcuts: {
      commandPalette: 'Ctrl+Shift+P',
      newTerminal: 'Ctrl+T',
      closeTerminal: 'Ctrl+W',
      nextTab: 'Ctrl+]',
      prevTab: 'Ctrl+[',
      toggleSidebar: 'Ctrl+B',
      settings: 'Ctrl+,',
      splitHorizontal: 'Ctrl+Shift+D',
      splitVertical: 'Ctrl+Shift+E',
      closePane: 'Ctrl+Shift+W'
    },
    customThemes: [],
    notifications: { claudeCode: true, openCode: true, codex: true, ohMyPi: true, qwenCode: true, copilotCli: true }
  }

  const settingsState = {
    settings,
    loaded: true,
    init: mockSettingsInit,
    openSettings: mockOpenSettings,
    closeSettings: vi.fn(),
    updateSetting: vi.fn(),
    settingsOpen: false
  }

  return {
    mockAddSession, mockRemoveSession, mockSetActive, mockToggleSidebar,
    mockNavigateNext, mockNavigatePrev, mockNavigateToIndex, mockLoadState,
    mockCreateWorkspace, mockRemoveSessionEverywhere, mockLoadFromPersisted,
    mockSettingsInit, mockOpenSettings,
    sessionState, wsState, settingsState,
    shownPrompts: {} as Record<string, any>
  }
})

vi.mock('../store/sessionStore', () => {
  const useSessionStore = (sel: (s: typeof hoisted.sessionState) => unknown) => sel(hoisted.sessionState)
  useSessionStore.getState = () => hoisted.sessionState
  return { useSessionStore, teardownSessionIPC: vi.fn(), buildSessionPersistedState: () => ({}), SESSION_COLORS: ['blue', 'green', 'amber', 'coral', 'purple', 'gray'] }
})

vi.mock('../store/workspaceStore', () => {
  const useWorkspaceStore = (sel: (s: typeof hoisted.wsState) => unknown) => sel(hoisted.wsState)
  useWorkspaceStore.getState = () => hoisted.wsState
  return { useWorkspaceStore, getFocusedSessionId: () => null }
})

vi.mock('../store/settingsStore', () => {
  const useSettingsStore = (sel: (s: typeof hoisted.settingsState) => unknown) => sel(hoisted.settingsState)
  useSettingsStore.getState = () => hoisted.settingsState
  return { useSettingsStore }
})

vi.mock('../store/dirtyScheduler', () => ({
  configureDirtyScheduler: vi.fn(),
  markDirty: vi.fn()
}))

vi.mock('../components/TitleBar/TitleBar', () => ({
  TitleBar: (props: any) => <div data-testid="titlebar" data-sidebar-visible={props.sidebarVisible} />
}))

vi.mock('../components/Sidebar/Sidebar', () => ({
  Sidebar: ({ onOpenMetrics }: Pick<Parameters<typeof Sidebar>[0], 'onOpenMetrics'>) => <div data-testid="sidebar"><button aria-label="Show performance metrics" onClick={onOpenMetrics} /></div>
}))

vi.mock('../components/Terminal/TerminalArea', () => ({
  TerminalArea: () => <div data-testid="terminal-area" />
}))

vi.mock('../components/StatusBar/StatusBar', () => ({
  StatusBar: (props: any) => <div data-testid="statusbar" data-metrics-open={props.metricsOpen} />
}))

vi.mock('../components/MetricsDashboard/MetricsDashboard', () => ({
  MetricsDashboard: ({ open, onClose }: Parameters<typeof MetricsDashboard>[0]) => open ? <section aria-label="Performance"><button aria-label="Close performance metrics" onClick={onClose} /></section> : null
}))

vi.mock('../components/SshMonitor/SshMonitorPanel', () => ({
  SshMonitorPanel: () => <div data-testid="ssh-monitor-panel" />
}))

vi.mock('../components/App/ContextMenu', () => ({
  ContextMenu: (props: any) => <div data-testid="context-menu" data-show={props.show} />
}))

vi.mock('../components/App/PromptDialog', async () => {
  const { useRef } = await import('react')
  return {
    PromptDialog: (props: { show: boolean; options: { title?: string } }) => {

      const lastTitle = useRef<string | null>(null)
      const title = props.options?.title
      if (props.show && title) {
        lastTitle.current = title
        hoisted.shownPrompts[title] = props.options
      } else if (!props.show && lastTitle.current) {
        delete hoisted.shownPrompts[lastTitle.current]
        lastTitle.current = null
      }
      return <div data-testid="prompt-dialog" />
    }
  }
})

vi.mock('../components/Settings/SettingsModal', () => ({
  SettingsModal: () => <div data-testid="settings-modal" />
}))

vi.mock('../components/App/Toasts', () => ({
  Toasts: () => <div data-testid="toasts" />
}))

import App from '../App'

let terminalAPI: Record<string, any>
const roots: ReturnType<typeof createRoot>[] = []

beforeEach(() => {
  terminalAPI = {
    metricsSetSampling: vi.fn(),
    kill: vi.fn(),
    stateLoad: vi.fn().mockResolvedValue(null),
    onDirectoryRequest: vi.fn(() => ({ ready: Promise.resolve(), unsubscribe: vi.fn() })),
    takeDirectoryRequests: vi.fn().mockResolvedValue([]),
    selectDirectory: vi.fn().mockResolvedValue({ canceled: true })
  }
  ;(window as any).terminalAPI = terminalAPI
  ;(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true
  hoisted.shownPrompts = {}
  hoisted.sessionState.sessions = []
  hoisted.sessionState.activeSessionId = null
  roots.forEach(r => r.unmount())
  roots.length = 0
  document.body.innerHTML = ''
  vi.clearAllMocks()
})

afterEach(() => {
  roots.forEach(r => r.unmount())
  roots.length = 0
  delete (window as any).terminalAPI
})

function render() {
  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = createRoot(container)
  roots.push(root)
  act(() => { root.render(<App />) })
  return { container, root }
}

function remote(id: string): TerminalSession {
  return { ...session(id), shell: 'ssh', ssh: { host: 'example.test' } }
}

function session(id: string): TerminalSession {
  return { id, title: id, shell: 'powershell', cwd: '', pid: 0, color: 'blue', collectionId: null, createdAt: 1 }
}

describe('App', () => {
  it('renders the terminal workbench without a permanent status bar', () => {
    const { container } = render()
    expect(container.querySelector('[data-testid="titlebar"]')).toBeTruthy()
    expect(container.querySelector('[data-testid="sidebar"]')).toBeTruthy()
    expect(container.querySelector('[data-testid="terminal-area"]')).toBeTruthy()
    expect(container.querySelector('[data-testid="statusbar"]')).toBeNull()
    expect(container.querySelector('[data-testid="toasts"]')).toBeTruthy()
    expect(container.querySelector('[data-testid="settings-modal"]')).toBeTruthy()
  })

  it('calls settingsInit on mount', () => {
    render()
    expect(hoisted.mockSettingsInit).toHaveBeenCalledTimes(1)
  })

  it('opens performance metrics from the sidebar and samples only while open', () => {
    const { container } = render()
    expect(container.querySelector('[aria-label="Performance"]')).toBeNull()
    expect(terminalAPI.metricsSetSampling).toHaveBeenLastCalledWith(false)
    act(() => { container.querySelector<HTMLButtonElement>('[aria-label="Show performance metrics"]')!.click() })
    expect(container.querySelector('[aria-label="Performance"]')).not.toBeNull()
    expect(terminalAPI.metricsSetSampling).toHaveBeenLastCalledWith(true)
    act(() => { container.querySelector<HTMLButtonElement>('[aria-label="Close performance metrics"]')!.click() })
    expect(container.querySelector('[aria-label="Performance"]')).toBeNull()
    expect(terminalAPI.metricsSetSampling).toHaveBeenLastCalledWith(false)
  })

  it('calls loadState on mount', () => {
    render()
    expect(hoisted.mockLoadState).toHaveBeenCalled()
  })

  it('opens queued Explorer folders only after restoring the workspace and loading settings', async () => {
    const cwd = 'D:\\项目 & tools\\a b'
    const take = vi.fn().mockResolvedValueOnce([cwd]).mockResolvedValueOnce([null, cwd, cwd])
    let signal!: () => void
    terminalAPI.onDirectoryRequest = (callback: () => void) => {
      signal = callback
      return { ready: Promise.resolve(), unsubscribe: vi.fn() }
    }
    terminalAPI.takeDirectoryRequests = take
    hoisted.mockLoadState.mockResolvedValueOnce({ workspaces: [], activeWorkspaceId: null })
    hoisted.settingsState.loaded = false
    const { root } = render()
    await act(async () => {})
    expect(hoisted.mockLoadFromPersisted).toHaveBeenCalledOnce()
    expect(take).not.toHaveBeenCalled()
    hoisted.settingsState.loaded = true
    await act(async () => root.render(<App />))
    expect(hoisted.mockAddSession).toHaveBeenCalledExactlyOnceWith({ cwd, shell: 'powershell' })
    hoisted.settingsState.settings.defaultShell = 'cmd'
    try {
      await act(async () => signal())
      expect(hoisted.mockAddSession).toHaveBeenCalledTimes(3)
      expect(hoisted.mockAddSession).toHaveBeenLastCalledWith({ cwd, shell: 'cmd' })
      expect(hoisted.mockCreateWorkspace).toHaveBeenCalledTimes(3)
      expect(hoisted.mockRemoveSession).not.toHaveBeenCalled()
    } finally {
      hoisted.settingsState.settings.defaultShell = 'powershell'
    }
  })

  it('handleNewTerminal creates session and workspace via Ctrl+T', () => {
    render()
    hoisted.mockAddSession.mockClear()
    hoisted.mockCreateWorkspace.mockClear()
    act(() => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 't', ctrlKey: true, bubbles: true }))
    })
    expect(hoisted.mockAddSession).toHaveBeenCalledWith({ cwd: undefined, shell: 'powershell' })

    expect(hoisted.mockCreateWorkspace).toHaveBeenCalledWith('sess-new', null)
  })



  it('Ctrl+W calls handleCloseSession when active session exists', () => {
    hoisted.sessionState.activeSessionId = 'sess-act'
    hoisted.sessionState.sessions = [session('sess-act')]
    render()
    hoisted.mockRemoveSession.mockClear()
    hoisted.mockRemoveSessionEverywhere.mockClear()
    terminalAPI.kill.mockClear()
    act(() => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'w', ctrlKey: true, bubbles: true }))
    })

    expect(terminalAPI.kill).not.toHaveBeenCalled()
    expect(hoisted.mockRemoveSession).toHaveBeenCalledWith('sess-act')
    expect(hoisted.mockRemoveSessionEverywhere).toHaveBeenCalledWith('sess-act')
  })

  it('Ctrl+B toggles sidebar', () => {
    render()
    hoisted.mockToggleSidebar.mockClear()
    act(() => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'b', ctrlKey: true, bubbles: true }))
    })
    expect(hoisted.mockToggleSidebar).toHaveBeenCalledOnce()
  })

  it('Ctrl+, opens settings', () => {
    render()
    hoisted.mockOpenSettings.mockClear()
    act(() => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: ',', ctrlKey: true, bubbles: true }))
    })
    expect(hoisted.mockOpenSettings).toHaveBeenCalledOnce()
  })

  it('Ctrl+] navigates next tab', () => {
    hoisted.sessionState.sessions = [session('a'), session('b')]
    render()
    hoisted.mockNavigateNext.mockClear()
    act(() => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: ']', ctrlKey: true, bubbles: true }))
    })
    expect(hoisted.mockNavigateNext).toHaveBeenCalledOnce()
  })

  it('Ctrl+[ navigates prev tab', () => {
    hoisted.sessionState.sessions = [session('a'), session('b')]
    render()
    hoisted.mockNavigatePrev.mockClear()
    act(() => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: '[', ctrlKey: true, bubbles: true }))
    })
    expect(hoisted.mockNavigatePrev).toHaveBeenCalledOnce()
  })

  it('Ctrl+1-9 navigates to index', () => {
    render()
    hoisted.mockNavigateToIndex.mockClear()
    act(() => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: '3', ctrlKey: true, bubbles: true }))
    })
    expect(hoisted.mockNavigateToIndex).toHaveBeenCalledWith(2)
  })

  it('skips keyboard shortcuts when focus is inside input', () => {
    const input = document.createElement('input')
    document.body.appendChild(input)
    input.focus()
    render()
    hoisted.mockAddSession.mockClear()
    hoisted.mockCreateWorkspace.mockClear()
    act(() => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 't', ctrlKey: true, bubbles: true }))
    })
    expect(hoisted.mockAddSession).not.toHaveBeenCalled()
  })

  it('renders splash dismiss element', () => {
    const splash = document.createElement('div')
    splash.id = 'patty-splash'
    document.body.appendChild(splash)
    render()
    expect(splash.classList.contains('patty-splash-hide')).toBe(true)
  })

  it('discards late and queued authentication requests for closed sessions', () => {
    hoisted.sessionState.sessions = [remote('a'), remote('b')]
    let auth!: (id: string, info: unknown) => void
    terminalAPI.onSshAuth = vi.fn(callback => { auth = callback; return vi.fn() })
    const { root } = render()
    act(() => auth('a', { kind: 'password', prompt: 'a?', attempt: 1 }))
    expect(hoisted.shownPrompts['a?']).toBeTruthy()
    hoisted.sessionState.sessions = [remote('b')]
    act(() => root.render(<App />))
    expect(hoisted.shownPrompts['a?']).toBeUndefined()
    act(() => auth('a', { kind: 'password', prompt: 'late?', attempt: 1 }))
    expect(hoisted.shownPrompts['late?']).toBeUndefined()
  })

  it('shows the ssh auth dialog on ssh:auth and responds on submit', () => {
    hoisted.sessionState.sessions = [remote('sess-1')]
    let authCb: ((id: string, info: unknown) => void) | null = null
    terminalAPI.onSshAuth = vi.fn((cb: typeof authCb) => { authCb = cb; return vi.fn() })
    terminalAPI.sshAuthRespond = vi.fn()
    render()
    expect(terminalAPI.onSshAuth).toHaveBeenCalled()
    act(() => {
      authCb!('sess-1', { kind: 'password', prompt: "deploy@10.0.0.5's password:", attempt: 1 })
    })
    const options = hoisted.shownPrompts["deploy@10.0.0.5's password:"]
    expect(options).toBeTruthy()
    expect(options.secret).toBe(true)
    expect(options.dismissOnOutside).toBe(false)
    expect(options.confirmationLabel).toBe('Remember password on this device')
    act(() => { options.onSubmit('hunter2', true) })
    expect(terminalAPI.sshAuthRespond).toHaveBeenCalledWith('sess-1', 'hunter2', true)
    expect(hoisted.shownPrompts["deploy@10.0.0.5's password:"]).toBeUndefined()
  })

  it('dismisses the command palette when SSH authentication arrives and keeps it closed afterward', async () => {
    hoisted.sessionState.sessions = [remote('remote')]
    let auth: ((id: string, info: unknown) => void) | null = null
    terminalAPI.onSshAuth = vi.fn((callback: typeof auth) => { auth = callback; return vi.fn() })
    terminalAPI.sshAuthRespond = vi.fn()
    render()
    await act(async () => window.dispatchEvent(new KeyboardEvent('keydown', { key: 'P', ctrlKey: true, shiftKey: true, bubbles: true })))
    expect(document.querySelector('[role="combobox"]')).not.toBeNull()
    act(() => auth?.('remote', { kind: 'password', prompt: 'SSH password', attempt: 1 }))
    expect(document.querySelector('[role="combobox"]')).toBeNull()
    act(() => hoisted.shownPrompts['SSH password'].onCancel())
    expect(document.querySelector('[role="combobox"]')).toBeNull()
  })

  it('cancelling the ssh auth dialog responds with null', () => {
    hoisted.sessionState.sessions = [remote('sess-1')]
    let authCb: ((id: string, info: unknown) => void) | null = null
    terminalAPI.onSshAuth = vi.fn((cb: typeof authCb) => { authCb = cb; return vi.fn() })
    terminalAPI.sshAuthRespond = vi.fn()
    render()
    act(() => {
      authCb!('sess-1', { kind: 'password', prompt: 'pw?', attempt: 1 })
    })
    act(() => { hoisted.shownPrompts['pw?'].onCancel() })
    expect(terminalAPI.sshAuthRespond).toHaveBeenCalledWith('sess-1', null)
  })

  it('shows the hostkey dialog on ssh:hostkey and trusts on submit', () => {
    hoisted.sessionState.sessions = [remote('sess-2')]
    let hostkeyCb: ((id: string, info: unknown) => void) | null = null
    terminalAPI.onSshHostkey = vi.fn((cb: typeof hostkeyCb) => { hostkeyCb = cb; return vi.fn() })
    terminalAPI.sshHostkeyRespond = vi.fn()
    render()
    act(() => {
      hostkeyCb!('sess-2', { host: '10.0.0.5', port: 22, fingerprint: 'SHA256:abc', keyType: 'ssh-ed25519' })
    })
    const options = hoisted.shownPrompts['Unknown host key']
    expect(options).toBeTruthy()
    expect(options.hideInput).toBe(true)
    expect(options.body).toContain('SHA256:abc')
    act(() => { options.onSubmit('') })
    expect(terminalAPI.sshHostkeyRespond).toHaveBeenCalledWith('sess-2', true)
    expect(hoisted.shownPrompts['Unknown host key']).toBeUndefined()
  })

  it('queues concurrent ssh auth requests and answers them FIFO', () => {
    hoisted.sessionState.sessions = [remote('sess-1'), remote('sess-2')]
    let authCb: ((id: string, info: unknown) => void) | null = null
    terminalAPI.onSshAuth = vi.fn((cb: typeof authCb) => { authCb = cb; return vi.fn() })
    terminalAPI.sshAuthRespond = vi.fn()
    render()
    act(() => {
      authCb!('sess-1', { kind: 'password', prompt: 'first?', attempt: 1 })
      authCb!('sess-2', { kind: 'password', prompt: 'second?', attempt: 1 })
    })
    expect(hoisted.shownPrompts['first?']).toBeTruthy()
    expect(hoisted.shownPrompts['second?']).toBeUndefined()
    act(() => { hoisted.shownPrompts['first?'].onSubmit('a') })
    expect(terminalAPI.sshAuthRespond).toHaveBeenCalledWith('sess-1', 'a', false)
    expect(hoisted.shownPrompts['second?']).toBeTruthy()
    act(() => { hoisted.shownPrompts['second?'].onSubmit('b') })
    expect(terminalAPI.sshAuthRespond).toHaveBeenCalledWith('sess-2', 'b', false)
  })
})
