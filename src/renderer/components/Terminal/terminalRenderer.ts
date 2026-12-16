import type { Terminal } from '@xterm/xterm'
import { WebglAddon } from '@xterm/addon-webgl'
import { CanvasAddon } from '@xterm/addon-canvas'
import { startWebglAtlasGuard } from './webglAtlasGuard'

type WebglInternals = { _renderer?: { _cursorBlinkStateManager?: { dispose?(): void } } }
type BrowserInternals = { _coreBrowserService?: { _screenDprMonitor?: { dispose?(): void } } }

function releaseDprMonitor(term: Terminal) {
  try {
    const core = (term as unknown as { _core?: BrowserInternals })._core
    core?._coreBrowserService?._screenDprMonitor?.dispose?.()
  } catch (error) {
    console.warn('Could not dispose of the terminal DPI monitor', error)
  }
}

type SelectionPoint = [number, number] | undefined
type SelectionChange = [start: SelectionPoint, end: SelectionPoint, columnSelectMode: boolean]
type SelectionRenderer = { handleSelectionChanged(...selection: SelectionChange): void }

function deferSelectionRedraws(term: Terminal) {
  const service = (term as unknown as { _core?: { _renderService?: SelectionRenderer } })._core?._renderService
  if (typeof service?.handleSelectionChanged !== 'function') return
  const draw = service.handleSelectionChanged
  let pending: SelectionChange | undefined
  const defer = (...selection: SelectionChange) => { pending = selection }
  service.handleSelectionChanged = defer
  return (replay: boolean) => {
    if (service.handleSelectionChanged !== defer) return
    service.handleSelectionChanged = draw
    if (replay && pending) service.handleSelectionChanged(...pending)
  }
}

let webglSupported: boolean | undefined
let imageCanvasUsers = 0
let restoreCanvas: (() => void) | undefined

function installImageCanvas() {
  const prototype = HTMLCanvasElement.prototype
  const original = prototype.getContext
  const getContext = function (this: HTMLCanvasElement, type: string, options?: CanvasRenderingContext2DSettings) {
    if (type === '2d' && options?.desynchronized && this.classList.contains('xterm-image-layer')) {
      return original.call(this, type, { ...options, desynchronized: false })
    }
    return Reflect.apply(original, this, arguments)
  } as typeof original
  prototype.getContext = getContext
  return () => {
    if (prototype.getContext === getContext) prototype.getContext = original
  }
}

function webglUsable(): boolean {
  if (webglSupported === undefined) {
    try {
      const gl = document.createElement('canvas').getContext('webgl2')
      if (!gl || gl.isContextLost()) {
        webglSupported = false
        return false
      }
      gl.clearColor(1, 0, 0, 1)
      gl.clear(gl.COLOR_BUFFER_BIT)
      const px = new Uint8Array(4)
      gl.readPixels(0, 0, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, px)
      webglSupported = px[0] > 200
    } catch {
      webglSupported = false
    }
  }
  return webglSupported
}

export function createTerminalRenderer(term: Terminal, container: HTMLElement) {
  let webgl: WebglAddon | undefined
  let canvas: CanvasAddon | undefined
  let stopGuard: (() => void) | undefined
  let resumeSelection: ReturnType<typeof deferSelectionRedraws>
  let lossTimer: ReturnType<typeof setTimeout> | undefined
  let disposed = false

  const releaseWebgl = () => {
    clearTimeout(lossTimer)
    lossTimer = undefined
    stopGuard?.()
    stopGuard = undefined
    const addon = webgl
    webgl = undefined
    if (!addon) return
    try {
      const renderer = (addon as unknown as WebglInternals)._renderer
      renderer?._cursorBlinkStateManager?.dispose?.()
    } catch (error) {
      console.warn('Could not stop the WebGL cursor', error)
    }
    try {
      addon.dispose()
    } catch (error) {
      console.warn('Could not dispose of the WebGL renderer', error)
    }
  }

  const show = () => {
    if (disposed || webgl || canvas) return
    if (webglUsable()) {
      try {
        webgl = new WebglAddon()
        term.loadAddon(webgl)
        stopGuard = startWebglAtlasGuard(webgl, () => term.refresh(0, term.rows - 1))
        return
      } catch {
        releaseWebgl()
      }
    }
    try {
      const fallback = new CanvasAddon()
      term.loadAddon(fallback)
      canvas = fallback
    } catch {
      console.warn('Canvas renderer failed to load, using built-in DOM renderer')
    }
  }

  const onContextLost = (event: Event) => {
    if (!webgl) return
    event.preventDefault()
    clearTimeout(lossTimer)
    lossTimer = setTimeout(() => {
      webglSupported = false
      releaseWebgl()
      show()
    }, 2000)
  }
  const onContextRestored = () => {
    if (lossTimer === undefined) return
    releaseWebgl()
    show()
  }

  container.addEventListener('webglcontextlost', onContextLost, true)
  container.addEventListener('webglcontextrestored', onContextRestored, true)
  if (++imageCanvasUsers === 1) restoreCanvas = installImageCanvas()

  return {
    setVisible(visible: boolean) {
      if (disposed) return
      if (!visible) {
        resumeSelection ??= deferSelectionRedraws(term)
        releaseWebgl()
        return
      }
      show()
      resumeSelection?.(true)
      resumeSelection = undefined
    },
    dispose() {
      if (disposed) return
      disposed = true
      resumeSelection?.(false)
      resumeSelection = undefined
      container.removeEventListener('webglcontextlost', onContextLost, true)
      container.removeEventListener('webglcontextrestored', onContextRestored, true)
      if (--imageCanvasUsers === 0) {
        restoreCanvas?.()
        restoreCanvas = undefined
      }
      releaseDprMonitor(term)
      releaseWebgl()
      canvas?.dispose()
      canvas = undefined
    }
  }
}
