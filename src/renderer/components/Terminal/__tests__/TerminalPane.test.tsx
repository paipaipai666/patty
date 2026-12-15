import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { createRoot } from 'react-dom/client'
import { act } from 'react-dom/test-utils'

const terminalInput = vi.hoisted(() => ({ deliver: (_data: string) => {}, key: (_event: KeyboardEvent): boolean => true }))


vi.mock('@xterm/xterm', () => {
  class MockTerminal {
    static instances: MockTerminal[] = []
    options: Record<string, unknown> = {}
    cols = 80
    rows = 24
    unicode = { activeVersion: '11' }
    _disposed = false
    writes: string[] = []
    constructor() {
      MockTerminal.instances.push(this)
    }
    open() {}
    loadAddon() {}
    onData(callback: (data: string) => void) {
      terminalInput.deliver = callback
      return { dispose() {} }
    }
    onKey() { return { dispose() {} } }
    attachCustomKeyEventHandler(callback: (event: KeyboardEvent) => boolean) { terminalInput.key = callback; return { dispose() {} } }
    registerOscHandler() { return { dispose() {} } }
    fit() {}
    focus() {}
    write(data: string) {
      if (this._disposed) throw new Error('write to disposed terminal')
      this.writes.push(data)
    }
    hasSelection() { return false }
    getSelection() { return '' }
    dispose() { this._disposed = true }
  }
  return { Terminal: MockTerminal }
})

vi.mock('@xterm/addon-fit', () => ({ FitAddon: class { fit() {} loadAddon() {} } }))
vi.mock('@xterm/addon-web-links', () => ({ WebLinksAddon: class { dispose() {} } }))
vi.mock('@xterm/addon-webgl', () => ({ WebglAddon: class { dispose() {} clearTextureAtlas() {} } }))
vi.mock('@xterm/addon-image', () => ({ ImageAddon: class { dispose() {} } }))
vi.mock('@xterm/addon-unicode11', () => ({ Unicode11Addon: class { dispose() {} } }))


vi.mock('../../../store/sessionStore', () => {
  const state = {
    sidebarTransitioning: false,
    markAgentRead: vi.fn(),
    updatePid: vi.fn(),
    updateCwd: vi.fn(),

  }
  const useSessionStore = (sel: (s: typeof state) => unknown) => sel(state)
  useSessionStore.getState = () => state
  return { useSessionStore }
})

vi.mock('../../../store/settingsStore', () => {
  const settings = {
    fontFamily: 'Consolas',
    fontSize: 14,
    cursorBlink: true,
    cursorStyle: 'block',
    opacity: 1,
    scrollback: 5000,
    theme: 'dark',
    customThemes: {}
  }
  const state = { settings }
  const useSettingsStore = (sel: (s: typeof state) => unknown) => sel(state)
  return { useSettingsStore }
})

vi.mock('../../../styles/themes', () => ({ getThemeColors: () => ({ terminal: {} }) }))
vi.mock('../../../utils/osc7Handler', () => ({ registerOsc7Handler: () => ({ dispose() {} }) }))
vi.mock('../../../utils/ompFrameObserver', () => ({ registerOmpFrameObserver: () => ({ refresh() {}, dispose() {} }) }))
vi.mock('../../../utils/shellReadiness', () => ({ markTerminalOpen: () => {} }))

import { TerminalPane } from '../TerminalPane'
import { useSessionStore } from '../../../store/sessionStore'
import type { LocalPtyMessage } from '../../../api'


let lastOnExit: (() => void) | undefined
let sshExit: ((code: number) => void) | undefined
const listening = () => ({ ready: Promise.resolve(), unsubscribe: vi.fn() })
const localReady = vi.fn().mockResolvedValue({ success: true, pid: 1234 })
const disconnect = vi.fn()

const terminalAPI = {
  write: vi.fn(),
  openLocalSession: vi.fn((_options, receive: (message: LocalPtyMessage) => void) => {
    lastOnExit = () => receive({ kind: 'exit', code: 0 })
    return { ready: localReady(), acknowledge: vi.fn(), dispose: disconnect }
  }),
  createSshSession: vi.fn().mockResolvedValue({ success: true, pid: 1234 }),
  onData: vi.fn(listening),
  onExit: vi.fn((_id: string, callback: (code: number) => void) => {
    sshExit = callback
    return listening()
  }),
  kill: vi.fn(),
  resize: vi.fn()
}

const session = { id: 'sess-c5', cwd: 'C:\\', shell: 'powershell.exe' } as any

beforeEach(() => {
  vi.useFakeTimers()
  ;(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true
  ;(globalThis as any).ResizeObserver = class {
    observe() {}
    unobserve() {}
    disconnect() {}
  }
  lastOnExit = undefined
  sshExit = undefined
  for (const fn of [...Object.values(terminalAPI), localReady, disconnect]) {
    fn.mockClear()
  }
  ;(window as any).terminalAPI = terminalAPI
  document.body.innerHTML = ''
})

afterEach(() => {
  vi.useRealTimers()
})

function render(paneSession = session) {
  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = createRoot(container)
  act(() => {
    root.render(<TerminalPane session={paneSession} visible={true} />)
  })
  return { container, root }
}

describe('TerminalPane PTY lifecycle (C5)', () => {
  it('typing forwards the bytes and marks the notice read without clearing agent state', () => {
    const { root } = render()
    vi.mocked(useSessionStore.getState().markAgentRead).mockClear()
    act(() => { terminalInput.key(new KeyboardEvent('keydown', { key: 'a' })); terminalInput.deliver('answer') })
    expect(terminalAPI.write).toHaveBeenCalledWith('sess-c5', 'answer')
    expect(useSessionStore.getState().markAgentRead).toHaveBeenCalledWith('sess-c5')
    act(() => root.unmount())
  })

  it('terminal protocol replies reach the backend without marking a notice read or selecting the pane', () => {
    const container = document.createElement('div')
    document.body.appendChild(container)
    const root = createRoot(container)
    const used = vi.fn()
    act(() => root.render(<TerminalPane session={session} visible={false} onUsed={used} />))
    vi.mocked(useSessionStore.getState().markAgentRead).mockClear()
    for (const reply of ['\x1b[1;1R', '\x1b[?62;4;9;22c', '\x1b[I', '\x1b[O']) {
      act(() => terminalInput.deliver(reply))
      expect(terminalAPI.write).toHaveBeenLastCalledWith('sess-c5', reply)
    }
    expect(used).not.toHaveBeenCalled()
    expect(useSessionStore.getState().markAgentRead).not.toHaveBeenCalled()
    act(() => root.unmount())
  })

  it('passes the shell reported by the native process to session state', async () => {
    const resolvedShell = { kind: 'powershell', executable: 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe' }
    localReady.mockResolvedValueOnce({ success: true, pid: 44, resolvedShell })
    const { root } = render({ ...session, shell: 'pwsh' })
    await act(async () => { await vi.advanceTimersByTimeAsync(0) })
    expect(useSessionStore.getState().updatePid).toHaveBeenLastCalledWith(session.id, 44, resolvedShell)
    act(() => root.unmount())
  })

  it('caps consecutive short-lived processes and leaves a manual restart available', async () => {
    const { root, container } = render()
    await act(async () => { await vi.advanceTimersByTimeAsync(0) })
    for (let count = 0; count < 6; count++) {
      act(() => lastOnExit!())
      await act(async () => { await vi.advanceTimersByTimeAsync(10000) })
    }
    expect(terminalAPI.openLocalSession).toHaveBeenCalledTimes(6)
    const restart = Array.from(container.querySelectorAll('button')).find(button => button.textContent === 'Restart terminal')
    expect(restart).toBeTruthy()
    await act(async () => restart!.click())
    expect(terminalAPI.openLocalSession).toHaveBeenCalledTimes(7)
    act(() => root.unmount())
  })

  it('resets the local retry budget only after a stable run', async () => {
    const { root } = render()
    await act(async () => { await vi.advanceTimersByTimeAsync(0) })
    act(() => lastOnExit!())
    await act(async () => { await vi.advanceTimersByTimeAsync(500) })
    act(() => lastOnExit!())
    await act(async () => { await vi.advanceTimersByTimeAsync(500) })
    expect(terminalAPI.openLocalSession).toHaveBeenCalledTimes(2)
    await act(async () => { await vi.advanceTimersByTimeAsync(30500) })
    act(() => lastOnExit!())
    await act(async () => { await vi.advanceTimersByTimeAsync(500) })
    expect(terminalAPI.openLocalSession).toHaveBeenCalledTimes(4)
    act(() => root.unmount())
  })

  it('does not spawn an orphaned PTY or reattach to a disposed terminal after unmount-during-retry', async () => {
    const { root } = render()


    await act(async () => {
      await vi.advanceTimersByTimeAsync(50)
    })
    expect(terminalAPI.openLocalSession).toHaveBeenCalledTimes(1)


    act(() => {
      lastOnExit!()
    })


    act(() => {
      root.unmount()
    })

    expect(disconnect).toHaveBeenCalledTimes(1)
    expect(terminalAPI.kill).not.toHaveBeenCalled()


    await act(async () => {
      await vi.advanceTimersByTimeAsync(500)
    })


    expect(terminalAPI.openLocalSession).toHaveBeenCalledTimes(1)
  })
})

describe('TerminalPane async local attach', () => {
  it('ignores a connection result that resolves after unmount', async () => {
    const { useToastStore } = await import('../../../store/toastStore')
    const { useSessionStore } = await import('../../../store/sessionStore')
    useToastStore.setState({ toasts: [] })
    ;(useSessionStore.getState().updatePid as ReturnType<typeof vi.fn>).mockClear()

    type CreateResult = { success: boolean; pid: number; error?: string }
    let resolveCreate: (value: CreateResult) => void = () => {}
    localReady.mockImplementationOnce(
      () => new Promise<CreateResult>((resolve) => { resolveCreate = resolve })
    )
    const { root } = render()

    await act(async () => {
      await vi.advanceTimersByTimeAsync(0)
    })
    expect(terminalAPI.openLocalSession).toHaveBeenCalledTimes(1)


    act(() => { root.unmount() })
    expect(terminalAPI.kill).not.toHaveBeenCalled()


    await act(async () => {
      resolveCreate({ success: false, pid: 0, error: 'cancelled' })
      await Promise.resolve()
    })
    expect(useToastStore.getState().toasts).toHaveLength(0)
    expect(useSessionStore.getState().updatePid).not.toHaveBeenCalled()

    expect(disconnect).toHaveBeenCalledTimes(1)
  })

  it('writes the backend error into the terminal on create failure', async () => {
    const { Terminal } = await import('@xterm/xterm')
    const instances = (Terminal as unknown as { instances: Array<{ writes: string[] }> }).instances
    const before = instances.length
    const { useToastStore } = await import('../../../store/toastStore')
    useToastStore.setState({ toasts: [] })
    localReady.mockResolvedValueOnce({
      success: false,
      pid: 0,
      error: 'auth: Authentication failed'
    })
    render()

    await act(async () => {
      await vi.advanceTimersByTimeAsync(0)
    })
    const term = instances[before]
    expect(term.writes.some((w) => w.includes('auth: Authentication failed'))).toBe(true)
    expect(useToastStore.getState().toasts.length).toBeGreaterThan(0)
  })


})

describe('TerminalPane WebGL context loss (M1)', () => {
  it('registers a context-loss handler so the WebGL addon can be re-created', () => {
    const container = document.createElement('div')
    document.body.appendChild(container)

    const addSpy = vi.spyOn(Element.prototype, 'addEventListener')
    const root = createRoot(container)
    act(() => {
      root.render(<TerminalPane session={session} visible={true} />)
    })
    const events = addSpy.mock.calls.map((c) => String(c[0]))
    addSpy.mockRestore()

    expect(events.some((e) => /contextlost/i.test(e))).toBe(true)
    act(() => root.unmount())
  })
})

describe('SSH terminal reconnection', () => {
  const remote = { ...session, ssh: { host: 'example.test' } }

  it('backs off on repeated transport loss, drops input during reconnect, and offers a manual retry', async () => {
    const { root, container } = render(remote)
    await act(async () => { await vi.advanceTimersByTimeAsync(0) })
    expect(terminalAPI.createSshSession).toHaveBeenCalledTimes(1)
    for (const [index, delay] of [1000, 2000, 4000].entries()) {
      act(() => sshExit?.(-1))
      expect(useSessionStore.getState().updatePid).toHaveBeenLastCalledWith(remote.id, 0)
      act(() => terminalInput.deliver('offline command'))
      expect(terminalAPI.write).not.toHaveBeenCalled()
      await act(async () => { await vi.advanceTimersByTimeAsync(delay - 1) })
      expect(terminalAPI.createSshSession).toHaveBeenCalledTimes(index + 1)
      await act(async () => { await vi.advanceTimersByTimeAsync(1) })
      expect(terminalAPI.createSshSession).toHaveBeenCalledTimes(index + 2)
    }
    act(() => sshExit?.(-1))
    await act(async () => { await vi.advanceTimersByTimeAsync(5000) })
    expect(terminalAPI.createSshSession).toHaveBeenCalledTimes(4)
    const reconnect = Array.from(container.querySelectorAll('button')).find((button) => button.textContent === 'Reconnect SSH')
    expect(reconnect).toBeTruthy()
    await act(async () => { reconnect?.click() })
    expect(terminalAPI.createSshSession).toHaveBeenCalledTimes(5)
    act(() => root.unmount())
  })

  it('offers a manual reconnect after the remote shell exits', async () => {
    const { root, container } = render(remote)
    await act(async () => { await vi.advanceTimersByTimeAsync(0) })
    act(() => sshExit?.(0))
    await act(async () => { await vi.advanceTimersByTimeAsync(5000) })
    expect(terminalAPI.createSshSession).toHaveBeenCalledTimes(1)
    expect(container.textContent).toContain('Reconnect SSH')
    act(() => root.unmount())
  })
})
