import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { createRoot } from 'react-dom/client'
import { act } from 'react-dom/test-utils'


type SelectionPoint = [number, number] | undefined
type DrawSelection = (start: SelectionPoint, end: SelectionPoint, column: boolean) => void
const selectionServices = vi.hoisted(() => [] as Array<{ handleSelectionChanged: ReturnType<typeof vi.fn<DrawSelection>> }>)

const monitors = vi.hoisted(() => [] as Array<{ dispose: ReturnType<typeof vi.fn> }>)

vi.mock('@xterm/xterm', () => {
  class MockTerminal {
    _core = {
      _renderService: { handleSelectionChanged: vi.fn<DrawSelection>() },
      _coreBrowserService: { _screenDprMonitor: { dispose: vi.fn() } }
    }
    constructor() {
      selectionServices.push(this._core._renderService)
      monitors.push(this._core._coreBrowserService._screenDprMonitor)
    }
    options: Record<string, unknown> = {}
    cols = 80
    rows = 24
    unicode = { activeVersion: '11' }
    _disposed = false
    writes: string[] = []
    open() {}
    loadAddon() {}
    onData() { return { dispose() {} } }
    onKey() { return { dispose() {} } }
    attachCustomKeyEventHandler() { return { dispose() {} } }
    registerOscHandler() { return { dispose() {} } }
    fit() {}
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
const renderers = vi.hoisted(() => [] as Array<{ stop: ReturnType<typeof vi.fn>; dispose: ReturnType<typeof vi.fn> }>)
vi.mock('@xterm/addon-webgl', () => ({ WebglAddon: class {
  stop = vi.fn()
  onAddTextureAtlasCanvas = () => ({ dispose: vi.fn() })
  onChangeTextureAtlas = () => ({ dispose: vi.fn() })
  dispose = vi.fn()
  _renderer = { _cursorBlinkStateManager: { dispose: this.stop } }
  constructor() { renderers.push(this) }
} }))
vi.mock('@xterm/addon-image', () => ({ ImageAddon: class { dispose() {} } }))
vi.mock('@xterm/addon-unicode11', () => ({ Unicode11Addon: class { dispose() {} } }))


vi.mock('../../../store/sessionStore', () => {
  const state = {
    sidebarTransitioning: false,
    markAgentRead: vi.fn(),
    updatePid: vi.fn(),
    updateCwd: vi.fn()
  }
  const useSessionStore = (sel: (s: typeof state) => unknown) => sel(state)
  useSessionStore.getState = () => state
  return { useSessionStore }
})
vi.mock('../../../styles/themes', () => ({ getThemeColors: () => ({ terminal: {} }) }))
vi.mock('../../../utils/osc7Handler', () => ({ registerOsc7Handler: () => ({ dispose() {} }) }))
vi.mock('../../../utils/ompFrameObserver', () => ({ registerOmpFrameObserver: () => ({ refresh() {}, dispose() {} }) }))
vi.mock('../../../utils/shellReadiness', () => ({ markTerminalOpen: () => {} }))

import { TerminalPane } from '../TerminalPane'
import { useSettingsStore } from '../../../store/settingsStore'

const terminalAPI = {
  write: vi.fn(),
  openLocalSession: vi.fn(() => ({
    ready: Promise.resolve({ success: true, pid: 1234 }),
    acknowledge: vi.fn(),
    dispose: vi.fn()
  })),
  kill: vi.fn(),
  resize: vi.fn()
}

const session = { id: 'sess-m4', cwd: 'C:\\', shell: 'powershell.exe' } as any

const getContext = HTMLCanvasElement.prototype.getContext
const canvasContext = vi.fn().mockImplementation((type: string) => type === 'webgl2' ? {
  isContextLost: () => false,
  clearColor: vi.fn(),
  clear: vi.fn(),
  readPixels: (...args: unknown[]) => { (args[6] as Uint8Array)[0] = 255 }
} : null)

beforeEach(() => {
  monitors.length = 0
  selectionServices.length = 0
  renderers.length = 0
  canvasContext.mockClear()
  HTMLCanvasElement.prototype.getContext = canvasContext
  vi.useFakeTimers()
  ;(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true
  ;(globalThis as any).ResizeObserver = class {
    observe() {}
    unobserve() {}
    disconnect() {}
  }
  terminalAPI.write.mockClear()
  terminalAPI.openLocalSession.mockClear()
  terminalAPI.kill.mockClear()
  terminalAPI.resize.mockClear()
  ;(window as any).terminalAPI = terminalAPI
  document.body.innerHTML = ''
})

afterEach(() => {
  HTMLCanvasElement.prototype.getContext = getContext
  vi.useRealTimers()
})

function render() {
  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = createRoot(container)
  act(() => {
    root.render(<TerminalPane session={session} visible={true} />)
  })
  return { container, root }
}

describe('TerminalPane renderer lifetime', () => {
  it('coalesces hidden selection redraws per pane and restores the last selection when shown', () => {
    const a = render()
    const b = render()
    const [service, peer] = selectionServices
    const draw = service.handleSelectionChanged
    const drawPeer = peer.handleSelectionChanged
    act(() => a.root.render(<TerminalPane session={session} visible={false} />))
    service.handleSelectionChanged(undefined, undefined, false)
    service.handleSelectionChanged([0, 1], [3, 2], false)
    service.handleSelectionChanged([1, 4], [3, 7], true)
    peer.handleSelectionChanged([0, 0], [4, 0], false)
    expect.soft(drawPeer).toHaveBeenCalledOnce()
    expect.soft(draw).not.toHaveBeenCalled()
    act(() => a.root.render(<TerminalPane session={session} visible />))
    expect.soft(draw).toHaveBeenCalledExactlyOnceWith([1, 4], [3, 7], true)
    expect.soft(draw.mock.contexts[0]).toBe(service)
    expect.soft(service.handleSelectionChanged).toBe(draw)
    act(() => a.root.render(<TerminalPane session={session} visible={false} />))
    service.handleSelectionChanged([2, 3], [5, 6], true)
    service.handleSelectionChanged(undefined, undefined, false)
    act(() => a.root.render(<TerminalPane session={session} visible />))
    act(() => { a.root.unmount(); b.root.unmount() })
    expect(draw).toHaveBeenCalledTimes(2)
    expect(draw).toHaveBeenLastCalledWith(undefined, undefined, false)
  })

  it('discards pending redraws when a pane closes and preserves a subsequent override', () => {
    const a = render()
    const b = render()
    const [service, peer] = selectionServices
    const draw = service.handleSelectionChanged
    act(() => {
      a.root.render(<TerminalPane session={session} visible={false} />)
      b.root.render(<TerminalPane session={session} visible={false} />)
    })
    service.handleSelectionChanged([0, 1], [3, 2], false)
    const replacement = vi.fn()
    peer.handleSelectionChanged = replacement
    act(() => { a.root.unmount(); b.root.unmount() })
    expect(draw).not.toHaveBeenCalled()
    expect(service.handleSelectionChanged).toBe(draw)
    expect(peer.handleSelectionChanged).toBe(replacement)
  })
  it('releases only the closing pane’s DPI monitor, including when hidden', () => {
    const a = render()
    const b = render()
    act(() => a.root.render(<TerminalPane session={session} visible={false} />))
    expect(monitors[0].dispose).not.toHaveBeenCalled()
    act(() => a.root.unmount())
    expect(monitors[1].dispose).not.toHaveBeenCalled()
    act(() => b.root.unmount())
    expect(monitors[0].dispose).toHaveBeenCalledOnce()
    expect(monitors[1].dispose).toHaveBeenCalledOnce()
  })

  it('stops blinking on hide, context replacement and unmount without changing settings', () => {
    const { root, container } = render()
    const pane = container.firstElementChild!
    act(() => root.render(<TerminalPane session={session} visible={false} />))
    expect(renderers).toHaveLength(1)
    expect(renderers[0].dispose).toHaveBeenCalledOnce()
    act(() => root.render(<TerminalPane session={session} visible />))
    act(() => {
      pane.dispatchEvent(new Event('webglcontextlost'))
      pane.dispatchEvent(new Event('webglcontextrestored'))
    })
    act(() => root.unmount())
    expect(renderers).toHaveLength(3)
    for (const renderer of renderers) {
      expect(renderer.stop).toHaveBeenCalledOnce()
      expect(renderer.stop).toHaveBeenCalledBefore(renderer.dispose)
      expect(renderer.dispose).toHaveBeenCalledOnce()
    }
    expect(useSettingsStore.getState().settings.cursorBlink).toBe(true)
  })

  it('cancels the pending fallback when the lost context is hidden', () => {
    const { root, container } = render()
    const pane = container.firstElementChild!
    act(() => { pane.dispatchEvent(new Event('webglcontextlost')) })
    act(() => root.render(<TerminalPane session={session} visible={false} />))
    act(() => { vi.advanceTimersByTime(2100) })
    act(() => { pane.dispatchEvent(new Event('webglcontextrestored')) })
    expect(renderers).toHaveLength(1)
    act(() => root.render(<TerminalPane session={session} visible />))
    expect(renderers).toHaveLength(2)
    act(() => root.unmount())
    for (const renderer of renderers) expect(renderer.stop).toHaveBeenCalledOnce()
  })

  it('leaves a later canvas override in place when the final terminal closes', () => {
    const { root } = render()
    const other = vi.fn().mockReturnValue(null)
    HTMLCanvasElement.prototype.getContext = other
    act(() => root.unmount())
    expect(HTMLCanvasElement.prototype.getContext).toBe(other)
  })

  it('shares the image layer workaround, passes through other canvases and restores the prototype', () => {
    const a = render()
    const b = render()
    const canvas = document.createElement('canvas')
    const options = { alpha: true, desynchronized: true }
    const installed = HTMLCanvasElement.prototype.getContext
    act(() => a.root.unmount())
    expect(HTMLCanvasElement.prototype.getContext).toBe(installed)
    canvas.getContext('2d', options)
    canvas.classList.add('xterm-image-layer')
    canvas.getContext('2d', options)
    act(() => b.root.unmount())
    expect(canvasContext.mock.calls.slice(-2)).toEqual([['2d', options], ['2d', { ...options, desynchronized: false }]])
    expect(HTMLCanvasElement.prototype.getContext).toBe(canvasContext)
    expect(options.desynchronized).toBe(true)
  })
})

describe('TerminalPane settings reactivity (M4)', () => {
  it('does not re-fit panes when a non-layout setting changes', async () => {
    const a = render()
    const b = render()

    await act(async () => {
      await vi.advanceTimersByTimeAsync(100)
    })
    const before = terminalAPI.resize.mock.calls.length


    const settings = useSettingsStore.getState().settings
    act(() => {
      useSettingsStore.setState({ settings: { ...settings, theme: 'light' } })
    })
    await act(async () => {
      await vi.advanceTimersByTimeAsync(50)
    })

    const delta = terminalAPI.resize.mock.calls.length - before
    expect(delta).toBe(0)

    a.root.unmount()
    b.root.unmount()
  })
})
