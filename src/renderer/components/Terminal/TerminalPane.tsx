import { useEffect, useRef, useCallback, useState } from 'react'
import { Terminal, type ITerminalOptions } from '@xterm/xterm'
import { invoke } from '@tauri-apps/api/core'
import { FitAddon } from '@xterm/addon-fit'
import { WebLinksAddon } from '@xterm/addon-web-links'
import { WebglAddon } from '@xterm/addon-webgl'
import { CanvasAddon } from '@xterm/addon-canvas'
import { ImageAddon } from '@xterm/addon-image'
import { Unicode11Addon } from '@xterm/addon-unicode11'
import '@xterm/xterm/css/xterm.css'
import { useSessionStore, type TerminalSession } from '../../store/sessionStore'
import { useOmpHistoryMetricsStore } from '../../store/ompHistoryMetricsStore'
import { toast } from '../../store/toastStore'
import { useSettingsStore } from '../../store/settingsStore'
import { getThemeColors } from '../../styles/themes'
import { perfMark, perfMeasure } from '../../../shared/perf'
import styles from './Terminal.module.css'
import { createIIPStreamPatcher } from './iipStreamPatcher'
import { cellAlignedLines, createIipStreamExtractor, findIipSlot, fitIipToCells } from './iipParser'
import type { CellSize, IipImage } from './iipParser'
import {
  buildSlotEraseSequence,
  commitIipPlacement,
  FALLBACK_CELL_SIZE,
  isStaleIipGeneration,
  readCellSize,
  resolveAnchor,
  type IipOverlayItem
} from './iipAnchor'
import { IipOverlay } from './IipOverlay'
import { OmpHistoryScrollbar } from './OmpHistoryScrollbar'
import { registerOsc7Handler } from '../../utils/osc7Handler'
import { registerOmpFrameObserver } from '../../utils/ompFrameObserver'
import { PaneProbe, panes as benchmarkPanes } from '../../benchmark/probe'
import type { PtyResult } from '../../api'
import { markTerminalOpen } from '../../utils/shellReadiness'
import { createPtyResizeQueue } from './ptyResizeQueue'
import { terminalOutputScheduler } from './outputScheduler'
import { startWebglAtlasGuard } from './webglAtlasGuard'

interface TerminalPaneProps {
  session: TerminalSession

                                                                              
  visible: boolean
  onUsed?: (id: string) => void
}

const SSH_TRANSPORT_LOST = -1
const SSH_RECONNECT_DELAYS = [1000, 2000, 4000]
const SSH_STABLE_CONNECTION_MS = 30000

const perfEnabled = (window as any).terminalAPI?.perfEnabled === true


let webglSupported: boolean | null = null
let webglPermanentlyLost = false

function webglUsable(): boolean {
  if (webglPermanentlyLost) return false
  if (webglSupported === null) {
    try {
      const gl = document.createElement('canvas').getContext('webgl2')
      if (!gl || gl.isContextLost()) {
        webglSupported = false
      } else {

        gl.clearColor(1, 0, 0, 1)
        gl.clear(gl.COLOR_BUFFER_BIT)
        const px = new Uint8Array(4)
        gl.readPixels(0, 0, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, px)
        webglSupported = px[0] > 200
      }
    } catch {
      webglSupported = false
    }
  }
  return webglSupported
}

export function TerminalPane({ session, visible, onUsed }: TerminalPaneProps) {
  const visibleRef = useRef(visible)
  visibleRef.current = visible
  const outputLaneRef = useRef<ReturnType<typeof terminalOutputScheduler.open> | null>(null)
  const containerRef = useRef<HTMLDivElement>(null)
  const termRef = useRef<Terminal | null>(null)
  const navigationObserverRef = useRef<ReturnType<typeof registerOmpFrameObserver> | null>(null)
  const fitAddonRef = useRef<FitAddon | null>(null)
  const ptyResizeRef = useRef<ReturnType<typeof createPtyResizeQueue> | null>(null)
  const webglAddonRef = useRef<WebglAddon | null>(null)
  const canvasAddonRef = useRef<CanvasAddon | null>(null)

  const contextLossTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const ptyCreatedRef = useRef(false)

  const atlasGuardRef = useRef<(() => void) | null>(null)
  const ptyRetryCountRef = useRef(0)
  const PTY_MAX_RETRIES = 5

  const sessionRef = useRef(session)
  sessionRef.current = session
  const onUsedRef = useRef(onUsed)
  onUsedRef.current = onUsed

  const iipPatcherRef = useRef<((data: string) => string) | null>(null)
  if (!iipPatcherRef.current) {
    iipPatcherRef.current = createIIPStreamPatcher()
  }

  const iipExtractRef = useRef<((data: string) => { out: string; images: IipImage[] }) | null>(null)
  if (!iipExtractRef.current) {
    iipExtractRef.current = createIipStreamExtractor()
  }
  const [iipItems, setIipItems] = useState<IipOverlayItem[]>([])
  const termForIipRef = useRef<Terminal | null>(null)
  const [cellSize, setCellSize] = useState<CellSize>(FALLBACK_CELL_SIZE)
  const cellSizeRef = useRef<CellSize>(cellSize)
  cellSizeRef.current = cellSize
  const applyCellSize = useCallback((next: CellSize) => {
    setCellSize((prev) =>
      prev.widthPx === next.widthPx && prev.heightPx === next.heightPx ? prev : next
    )
  }, [])
  const [iipScrollTick, setIipScrollTick] = useState(0)


  const iipItemsRef = useRef(iipItems)
  iipItemsRef.current = iipItems
  useEffect(() => {
    if (iipItems.length === 0) return
    let raf = 0
    let last = ''
    let lastBufLen = -1
    const slotMisses: Record<number, number> = {}

    const w = window as unknown as { __iipLiveBaseY?: number; __iipTick?: number }
    const tick = () => {
      const term = termForIipRef.current
      const buf = term?.buffer.active
      const baseY = buf?.baseY ?? 0
      const top = term?.element?.querySelector('.xterm-viewport')?.scrollTop ?? 0
      w.__iipLiveBaseY = baseY
      const key = `${baseY}:${top}`
      if (key !== last) {
        last = key
        w.__iipTick = Date.now()
        setIipScrollTick((t) => t + 1)
      }
      if (term && buf) {
        if (buf.length < lastBufLen) {

          lastBufLen = buf.length
          for (const k of Object.keys(slotMisses)) delete slotMisses[Number(k)]
          setIipItems([])
        } else {
          lastBufLen = buf.length
          const items = iipItemsRef.current
          const aliveIds: Record<number, true> = {}
          for (const it of items) aliveIds[it.id] = true
          for (const k of Object.keys(slotMisses)) {
            if (!aliveIds[Number(k)]) delete slotMisses[Number(k)]
          }
          const deadIds: Record<number, true> = {}
          for (const it of items) {
            if (it.fromSlot !== true || it.slotRow < 0) continue
            const line = buf.getLine(it.slotRow)
            const alive =
              !!line && it.slotCol < line.length && line.getCell(it.slotCol)?.getChars() === it.slot
            if (alive) {
              delete slotMisses[it.id]
            } else {
              slotMisses[it.id] = (slotMisses[it.id] ?? 0) + 1
              if (slotMisses[it.id] >= 3) deadIds[it.id] = true
            }
          }
          if (Object.keys(deadIds).length > 0) {
            setIipItems((prev) => prev.filter((x) => !deadIds[x.id]))
          }
        }
      }
      raf = requestAnimationFrame(tick)
    }
    raf = requestAnimationFrame(tick)
    const vp = termForIipRef.current?.element?.querySelector('.xterm-viewport')
    const onScroll = () => setIipScrollTick((t) => t + 1)
    vp?.addEventListener('scroll', onScroll, { passive: true })
    return () => {
      cancelAnimationFrame(raf)
      vp?.removeEventListener('scroll', onScroll)
    }
  }, [iipItems.length])



     
  const placeIipImage = (term: Terminal, image: IipImage) => {
    const key =
      image.payloadBase64.length +
      ':' +
      image.payloadBase64.slice(0, 32) +
      ':' +
      image.payloadBase64.slice(-32)

    const generation = ptyGenerationRef.current
    const buf = term.buffer.active

    const lines = cellAlignedLines(buf)
    const hit = findIipSlot(lines, image.slot)
    const cursorAbs = buf.baseY + buf.cursorY

    const el = new Image()
    el.onload = () => {
      if (isStaleIipGeneration(generation, ptyGenerationRef.current)) return
      const measured = readCellSize(term)
      const cell = measured ?? cellSizeRef.current
      if (measured) applyCellSize(measured)
      const fit = fitIipToCells(
        image,
        { widthPx: el.naturalWidth || 800, heightPx: el.naturalHeight || 600 },
        cell,
        term.cols
      )

      const anchor = resolveAnchor(hit, lines, cursorAbs, fit.rows)
      ;(window as unknown as { __iipLast?: unknown }).__iipLast = {
        hit,
        cursorAbs,
        fit,
        anchor,
        baseY: term.buffer.active.baseY,
        topY: anchor.topY,
      }
      setIipItems((prevItems) =>
        commitIipPlacement(
          prevItems,
          {
            id: 0,
            key,
            dataUrl: image.dataUrl,
            bufferY: anchor.topY,
            col: anchor.col,
            fromSlot: anchor.fromSlot,
            slot: image.slot,
            slotRow: hit?.row ?? -1,
            slotCol: hit?.col ?? -1,
            rows: fit.rows,
            cols: fit.cols,
          },
          lines
        )
      )
    }
    el.onerror = () => {
      if (isStaleIipGeneration(generation, ptyGenerationRef.current)) return
      if (!hit) return
      const planted = buf.getLine(hit.row)?.getCell(hit.col)?.getChars()
      if (planted !== image.slot) return
      const erase = buildSlotEraseSequence(hit, {
        topY: buf.viewportY,
        rows: term.rows,
        cols: term.cols
      })
      if (erase) term.write(erase)
    }
    el.src = image.dataUrl
  }
  const resizeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)

  const scaleBridgeRef = useRef<{ w: number; h: number; el: HTMLElement } | null>(null)

  const retryTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const cleanupDataRef = useRef<(() => void) | null>(null)
  const cleanupExitRef = useRef<(() => void) | null>(null)

  const ptyGenerationRef = useRef(0)
  const firstDataReceivedRef = useRef(false)

  const [hasData, setHasData] = useState(false)
  const [reconnectSsh, setReconnectSsh] = useState<(() => void) | null>(null)
  const renderCountRef = useRef(0)
  const updatePid = useSessionStore((s) => s.updatePid)
  const updateCwd = useSessionStore((s) => s.updateCwd)

  const fontFamily = useSettingsStore((s) => s.settings.fontFamily)
  const fontSize = useSettingsStore((s) => s.settings.fontSize)
  const cursorBlink = useSettingsStore((s) => s.settings.cursorBlink)
  const cursorStyle = useSettingsStore((s) => s.settings.cursorStyle)
  const opacity = useSettingsStore((s) => s.settings.opacity)
  const theme = useSettingsStore((s) => s.settings.theme)
  const customThemes = useSettingsStore((s) => s.settings.customThemes)
  const scrollback = useSettingsStore((s) => s.settings.scrollback)

  if (perfEnabled) {
    renderCountRef.current++
    if (renderCountRef.current % 10 === 1) {
      console.log(`[perf] TerminalPane[${session.id.slice(0, 8)}] renders: ${renderCountRef.current}`)
    }
  }

  const fitTerminal = useCallback(
    (skipResize = false) => {
      if (fitAddonRef.current && termRef.current) {
        try {
          const term = termRef.current
          fitAddonRef.current.fit()
          const measured = readCellSize(termRef.current)
          if (measured) applyCellSize(measured)

          if (!skipResize && ptyCreatedRef.current) {
            ptyResizeRef.current?.request({ cols: term.cols, rows: term.rows })
          }
        } catch (error) {
          toast(`Failed to resize terminal: ${String(error)}`)
        }
      }
    },
    [session.id, applyCellSize]
  )

  const beginScaleBridge = useCallback(() => {
    const root = containerRef.current?.querySelector('.xterm') as HTMLElement | null
    if (!root) return
    const rect = root.getBoundingClientRect()
    if (rect.width <= 0 || rect.height <= 0) {
      scaleBridgeRef.current = null
      return
    }
    scaleBridgeRef.current = { w: rect.width, h: rect.height, el: root }
    root.style.transformOrigin = 'top left'

    root.style.transform = `scale(1, 1)`
  }, [])

  const updateScaleBridge = useCallback(() => {
    const base = scaleBridgeRef.current
    const container = containerRef.current
    if (!base || !container) return
    const cw = container.clientWidth
    const ch = container.clientHeight
    if (base.w <= 0 || base.h <= 0 || cw <= 0 || ch <= 0) return
    base.el.style.transform = `scale(${cw / base.w}, ${ch / base.h})`
  }, [])

  const endScaleBridge = useCallback(() => {
    const base = scaleBridgeRef.current
    scaleBridgeRef.current = null
    if (base?.el) {
      base.el.style.transform = ''
      base.el.style.transformOrigin = ''
    }
  }, [])



  useEffect(() => {
    if (!containerRef.current) return
    const container = containerRef.current


    ptyCreatedRef.current = false
    firstDataReceivedRef.current = false
    setHasData(false)
    markTerminalOpen(session.id, session.shell)
    if (perfEnabled) perfMark('terminal:mount')
    cleanupDataRef.current?.()
    cleanupExitRef.current?.()
    cleanupDataRef.current = null
    cleanupExitRef.current = null

    const termOptions: Record<string, unknown> = {
      fontFamily: `'${fontFamily}', Consolas, 'Courier New', monospace`,
      fontSize: fontSize,
      lineHeight: 1.2,
      letterSpacing: 0,
      fontLigatures: true,
      cursorBlink: cursorBlink,
      cursorStyle: cursorStyle,
      allowTransparency: opacity < 1,
      allowProposedApi: true,
      bracketedPasteMode: true,
      theme: getThemeColors(theme, customThemes).terminal,
      scrollback: scrollback,
      convertEol: false,
      rescaleOverlappingGlyphs: true
    }
    if (perfEnabled) perfMark('terminal:xterm-construct')
    const term = new Terminal(termOptions as ITerminalOptions)
    termForIipRef.current = term

    const bumpIip = () => {
      if (iipItemsRef.current.length === 0) return
      setIipScrollTick((t) => t + 1)
    }
    if (typeof (term as unknown as { onRender?: unknown }).onRender === 'function') {
      ;(term as unknown as { onRender: (cb: () => void) => unknown }).onRender(bumpIip)
    }
    if (typeof term.onScroll === 'function') {
      term.onScroll(bumpIip)
    }
    if (perfEnabled) perfMeasure('terminal:xterm-construct', 'terminal:xterm-construct')


    term.attachCustomKeyEventHandler((e) => {
      if (e.type === 'keydown' && !['Control', 'Alt', 'Shift', 'Meta'].includes(e.key)) {
        useSessionStore.getState().markAgentRead(session.id)
        onUsedRef.current?.(session.id)
      }
      if (!e.ctrlKey || e.altKey || e.metaKey) return true

      const isDown = e.type === 'keydown'
      const key = e.key
      const hasSelection = term.hasSelection()

      if (e.shiftKey) {
        if (key === 'C' || key === 'c') {
          if (isDown) {
            const selection = term.getSelection()
            if (selection) navigator.clipboard.writeText(selection)
          }
          return false
        }
        if (key === 'V' || key === 'v') {
          if (isDown) {
            navigator.clipboard.readText().then((text) => {
              if (text) term.paste(text)
            })
          }
          return false
        }
        return true
      }

      if (key === 'C' || key === 'c') {
        if (hasSelection) {
          if (isDown) navigator.clipboard.writeText(term.getSelection())
          return false
        }
        return true
      }

      if (key === 'V' || key === 'v') {
        if (isDown) {
          navigator.clipboard.readText().then((text) => {
            if (text) term.paste(text)
          })
        }
        return false
      }

      return true
    })

    const fitAddon = new FitAddon()
    const webLinksAddon = new WebLinksAddon()
    const unicode11Addon = new Unicode11Addon()

    if (perfEnabled) perfMark('terminal:load-addons')
    term.loadAddon(fitAddon)
    term.loadAddon(webLinksAddon)
    if (perfEnabled) perfMeasure('terminal:load-addons', 'terminal:load-addons')

    if (perfEnabled) perfMark('terminal:term-open')
    term.open(container)
    if (perfEnabled) perfMeasure('terminal:term-open', 'terminal:term-open')


    const onPaste = (e: ClipboardEvent) => { e.preventDefault(); e.stopPropagation() }
    container.addEventListener('paste', onPaste, true)


    const textarea = container.querySelector(
      'textarea.xterm-helper-textarea'
    ) as HTMLElement | null

    let isComposing = false
    let savedLeft = ''
    let savedTop = ''
    let savedScrollIntoView: (() => void) | null = null

    const blockTextareaStyles = () => {
      if (!textarea) return
      const s = textarea.style as any
      savedLeft = s.left
      savedTop = s.top
      Object.defineProperty(s, 'left', {
        set: () => {},
        get: () => savedLeft,
        configurable: true
      })
      Object.defineProperty(s, 'top', {
        set: () => {},
        get: () => savedTop,
        configurable: true
      })
      savedScrollIntoView = textarea.scrollIntoView.bind(textarea)
      textarea.scrollIntoView = () => {}
    }

    const unblockTextareaStyles = () => {
      if (!textarea) return
      const s = textarea.style as any
      delete s.left
      delete s.top
      if (savedScrollIntoView) textarea.scrollIntoView = savedScrollIntoView
    }

    const onCompositionStart = () => {
      isComposing = true
      blockTextareaStyles()
    }
    const onCompositionEnd = () => {
      isComposing = false
      unblockTextareaStyles()
    }

    if (textarea) {
      textarea.addEventListener('compositionstart', onCompositionStart)
      textarea.addEventListener('compositionend', onCompositionEnd)
    }


    let webglAddon: WebglAddon | null = null
    let canvasAddon: CanvasAddon | null = null
    if (perfEnabled) perfMark('terminal:webgl-init')
    if (visible) {
      try {
        if (webglUsable()) {
          webglAddon = new WebglAddon()
          term.loadAddon(webglAddon)
        } else {
          canvasAddon = new CanvasAddon()
          term.loadAddon(canvasAddon)
        }
      } catch {
        console.warn('GPU renderer failed to load, using built-in DOM renderer')
      }
    }
    if (perfEnabled) perfMeasure('terminal:webgl-init', 'terminal:webgl-init')

    if (webglAddon) {
      atlasGuardRef.current = startWebglAtlasGuard(webglAddon, () => term.refresh(0, term.rows - 1))
    }


    if (!(window as any).__imageAddonPatchApplied) {
      const _orig = HTMLCanvasElement.prototype.getContext
      HTMLCanvasElement.prototype.getContext = function (this: HTMLCanvasElement, type: string, options?: any) {
        if (type === '2d' && options?.desynchronized) {
          options = { ...options, desynchronized: false }
        }
        return _orig.call(this, type, options)
      } as typeof HTMLCanvasElement.prototype.getContext
      ;(window as any).__imageAddonPatchApplied = true
    }
    if (perfEnabled) perfMark('terminal:image-addon-init')
    try {
      term.loadAddon(new ImageAddon())
    } catch {
      console.warn('Image addon failed to load')
    }

    if (perfEnabled) perfMeasure('terminal:image-addon-init', 'terminal:image-addon-init')

    term.loadAddon(unicode11Addon)
    term.unicode.activeVersion = '11'

    termRef.current = term
    ptyResizeRef.current = createPtyResizeQueue(
      ({ cols, rows }) => window.terminalAPI.resize(session.id, cols, rows),
      (error) => toast(`Failed to resize terminal: ${String(error)}`)
    )
    fitAddonRef.current = fitAddon
    webglAddonRef.current = webglAddon
    canvasAddonRef.current = canvasAddon


    const onContextLost = (e: Event) => {
      e.preventDefault()
      if (contextLossTimerRef.current) clearTimeout(contextLossTimerRef.current)
      contextLossTimerRef.current = setTimeout(() => {
        contextLossTimerRef.current = null
        webglPermanentlyLost = true
        atlasGuardRef.current?.()
        atlasGuardRef.current = null
        try { webglAddonRef.current?.dispose() } catch {                        }
        webglAddonRef.current = null
        try {
          const fallback = new CanvasAddon()
          term.loadAddon(fallback)
          canvasAddonRef.current = fallback
        } catch {

        }
      }, 2000)
    }
    const onContextRestored = () => {
      if (contextLossTimerRef.current) {
        clearTimeout(contextLossTimerRef.current)
        contextLossTimerRef.current = null
      }
      try {
        if (webglAddonRef.current) {
          try { webglAddonRef.current.dispose() } catch {                        }
        }
        const wgl = new WebglAddon()
        term.loadAddon(wgl)
        webglAddonRef.current = wgl
        atlasGuardRef.current?.()
        atlasGuardRef.current = startWebglAtlasGuard(wgl, () => term.refresh(0, term.rows - 1))
      } catch {

      }
    }
    container.addEventListener('webglcontextlost', onContextLost, true)
    container.addEventListener('webglcontextrestored', onContextRestored, true)


    const probe = import.meta.env.MODE === 'benchmark' ? new PaneProbe(term, () => visibleRef.current) : null
    if (probe) benchmarkPanes.set(session.id, probe)
    const osc7Disposable = registerOsc7Handler(term, session.id, (id, cwd) => {
      if (probe && !probe.readyAt) probe.readyAt = performance.now()
      updateCwd(id, cwd)

    })
    const navigationObserver = registerOmpFrameObserver(term, {
      visible: () => visibleRef.current && !document.hidden && container.getClientRects().length > 0,
      observe: position => { void invoke('omp_navigation_observe', { paneId: session.id, position }).catch(() => {}) },
      onScrollMetrics: metrics => useOmpHistoryMetricsStore.getState().record(session.id, metrics)
    })
    navigationObserverRef.current = navigationObserver
    let detachNavigationVerification: (() => void) | undefined
    let navigationVerificationDisposed = false
    if (import.meta.env.MODE === 'integration') {
      void import('../../verification/omp').then(({ attachNavigationTerminal }) => {
        if (!navigationVerificationDisposed) detachNavigationVerification = attachNavigationTerminal(session.id, term)
      })
    }


    let sshWasConnected = false
    term.onData((data) => {
      if (sshWasConnected && !ptyCreatedRef.current) return
      window.terminalAPI.write(session.id, data)
    })


    ptyRetryCountRef.current = 0

    let effectDisposed = false
    let sshRetries = 0
    const offerSshReconnect = () => setReconnectSsh(() => () => {
      sshRetries = 0
      startPty()
      term.focus()
    })
    const startPty = () => {
      setReconnectSsh(null)
      if (retryTimerRef.current) {
        clearTimeout(retryTimerRef.current)
        retryTimerRef.current = null
      }
      cleanupDataRef.current?.()
      cleanupExitRef.current?.()
      if (perfEnabled) perfMark('terminal:create-session-ipc-start')
      const generation = ++ptyGenerationRef.current

      setIipItems([])


      const current = () => !effectDisposed && generation === ptyGenerationRef.current
      const live = useSessionStore.getState().sessions?.find((s) => s.id === session.id) ?? sessionRef.current
      const createdSize = { cols: term.cols, rows: term.rows }
      let started = false
      let sshConnectedAt = 0
      const pending: (() => void)[] = []
      const deliver = (action: () => void) => {
        if (!current()) return
        if (started) action()
        else pending.push(action)
      }
      const writeLive = (data: string, consumed?: () => void) => {
        if (!firstDataReceivedRef.current) {
          firstDataReceivedRef.current = true
          setHasData(true)
          if (perfEnabled) perfMeasure('terminal:first-data', 'terminal:create-session-ipc-start')
        }
        const extracted = iipExtractRef.current!(data)
        const placeAll = () => {
          if (!current()) return
          for (const image of extracted.images) placeIipImage(term, image)
          consumed?.()
        }
        if (extracted.out || consumed) term.write(extracted.out, placeAll)
        else placeAll()
      }
      const finish = () => {
        ptyCreatedRef.current = false
        ptyResizeRef.current?.reset(null)
        term.write('\r\n\x1b[90m[Process exited]\x1b[0m\r\n')

        ptyRetryCountRef.current++
        if (ptyRetryCountRef.current < PTY_MAX_RETRIES) {
          retryTimerRef.current = setTimeout(() => startPty(), 500)
        } else {
          term.write('\x1b[90m[Auto-restart limit reached]\x1b[0m\r\n')
        }
      }
      const finishSsh = (exitCode: number) => {
        ptyCreatedRef.current = false
        ptyResizeRef.current?.reset(null)
        setHasData(true)
        if (exitCode !== SSH_TRANSPORT_LOST) {
          term.write(`\r\n\x1b[90m[SSH session ended (exit code ${exitCode})]\x1b[0m\r\n`)
          offerSshReconnect()
          return
        }
        if (Date.now() - sshConnectedAt >= SSH_STABLE_CONNECTION_MS) sshRetries = 0
        const delay = SSH_RECONNECT_DELAYS[sshRetries++]
        if (delay === undefined) {
          term.write('\r\n\x1b[90m[SSH connection lost. Auto-reconnect limit reached.]\x1b[0m\r\n')
          offerSshReconnect()
          return
        }
        term.write(`\r\n\x1b[90m[SSH connection lost. Reconnecting in ${delay / 1000}s…]\x1b[0m\r\n`)
        retryTimerRef.current = setTimeout(startPty, delay)
      }
      const ready = (result: PtyResult) => {
        if (!current()) return
        if (perfEnabled) perfMeasure('terminal:create-session-ipc', 'terminal:create-session-ipc-start')
        if (result.success && result.pid) {
          updatePid(session.id, result.pid)
          if (result.windowsPty) term.options.windowsPty = result.windowsPty
          ptyResizeRef.current?.reset(createdSize)
          ptyResizeRef.current?.request({ cols: term.cols, rows: term.rows })
          ptyCreatedRef.current = true
          ptyRetryCountRef.current = 0
          if (live.ssh) {
            sshConnectedAt = Date.now()
            sshWasConnected = true
          }
        }
        started = true
        for (const action of pending.splice(0)) action()
        if (!result.success || !result.pid) {
          const message = result.error ?? 'unknown error'
          if (live.ssh) offerSshReconnect()
          toast(`Failed to start terminal: ${message}`)
          term.write(`\r\n\x1b[31m[Connection failed: ${message}]\x1b[0m\r\n`)
          setHasData(true)
        }
      }
      const failed = (error: unknown) => ready({ success: false, pid: 0, error: String(error) })
      if (live.ssh) {
        const target = live.ssh
        const dataSub = window.terminalAPI.onData(session.id, (data) => {
          const parsed = probe?.receive(data)
          deliver(() => writeLive(data, parsed))
        })
        const exitSub = window.terminalAPI.onExit(session.id, (exitCode) => deliver(() => finishSsh(exitCode)))
        cleanupDataRef.current = dataSub.unsubscribe
        cleanupExitRef.current = exitSub.unsubscribe
        void Promise.all([dataSub.ready, exitSub.ready]).then(async () => {
          if (current()) ready(await window.terminalAPI.createSshSession(session.id, createdSize.cols, createdSize.rows, target))
        }).catch(failed)
      } else {
        const lane = terminalOutputScheduler.open(visibleRef.current)
        outputLaneRef.current = lane
        const attachment = window.terminalAPI.openLocalSession({ id: session.id, cwd: live.cwd, shell: live.shell, ...createdSize }, (message) => {
          if (message.kind === 'data') {
            const parsed = probe?.receive(message.text)
            deliver(() => lane.push((done) => writeLive(message.text, () => {
              parsed?.()
              attachment.acknowledge(message.sequence)
              done()
            })))
          }
          else deliver(finish)
        })
        cleanupDataRef.current = () => {
          lane.dispose()
          if (outputLaneRef.current === lane) outputLaneRef.current = null
          attachment.dispose()
        }
        cleanupExitRef.current = null
        void attachment.ready.then(ready, failed)
      }
    }


    if (perfEnabled) perfMeasure('terminal:mount-to-init-timer', 'terminal:mount')
    fitAddon.fit()
    startPty()

    return () => {
      effectDisposed = true
      container.removeEventListener('webglcontextlost', onContextLost, true)
      container.removeEventListener('webglcontextrestored', onContextRestored, true)
      container.removeEventListener('paste', onPaste, true)
      osc7Disposable.dispose()
      navigationObserver.dispose()
      navigationVerificationDisposed = true
      detachNavigationVerification?.()
      navigationObserverRef.current = null
      if (retryTimerRef.current) {
        clearTimeout(retryTimerRef.current)
        retryTimerRef.current = null
      }
      atlasGuardRef.current?.()
      atlasGuardRef.current = null
      if (contextLossTimerRef.current) {
        clearTimeout(contextLossTimerRef.current)
        contextLossTimerRef.current = null
      }
      if (isComposing) unblockTextareaStyles()
      textarea?.removeEventListener('compositionstart', onCompositionStart)
      textarea?.removeEventListener('compositionend', onCompositionEnd)
      cleanupDataRef.current?.()
      cleanupExitRef.current?.()
      if (probe) {
        probe.dispose()
        benchmarkPanes.delete(session.id)
      }
      webglAddonRef.current?.dispose()
      canvasAddonRef.current?.dispose()
      ptyResizeRef.current?.dispose()
      ptyResizeRef.current = null
      term.dispose()
      termRef.current = null
      fitAddonRef.current = null
      webglAddonRef.current = null
      canvasAddonRef.current = null
    }
  }, [session.id])



  useEffect(() => {
    const term = termRef.current
    if (!term) return

    outputLaneRef.current?.setVisible(visible)
    if (visible) {
      if (!webglAddonRef.current && !canvasAddonRef.current) {
        try {
          if (webglUsable()) {
            const wgl = new WebglAddon()
            term.loadAddon(wgl)
            webglAddonRef.current = wgl
            atlasGuardRef.current = startWebglAtlasGuard(wgl, () => term.refresh(0, term.rows - 1))
          } else {
            const fallback = new CanvasAddon()
            term.loadAddon(fallback)
            canvasAddonRef.current = fallback
          }
        } catch {

        }
      }
    } else {

      atlasGuardRef.current?.()
      atlasGuardRef.current = null
      if (webglAddonRef.current) {
        try { webglAddonRef.current.dispose() } catch {                        }
        webglAddonRef.current = null
      }
    }

  }, [visible])



  useEffect(() => {
    if (visible) {
      navigationObserverRef.current?.refresh()

      setTimeout(() => fitTerminal(!ptyCreatedRef.current), 10)
    }
  }, [visible, fitTerminal])



  const sidebarTransitioning = useSessionStore((s) => s.sidebarTransitioning)
  const wasTransitioningRef = useRef(false)

  useEffect(() => {
    if (sidebarTransitioning && !wasTransitioningRef.current) {
      beginScaleBridge()
      updateScaleBridge()
    } else if (!sidebarTransitioning && wasTransitioningRef.current) {
      endScaleBridge()
      fitTerminal()
    }
    wasTransitioningRef.current = sidebarTransitioning
  }, [sidebarTransitioning, fitTerminal, beginScaleBridge, updateScaleBridge, endScaleBridge])



  useEffect(() => {
    if (!containerRef.current) return

    const observer = new ResizeObserver(() => {
      if (!visible) return

      if (useSessionStore.getState().sidebarTransitioning) {
        updateScaleBridge()
        return
      }
      if (!ptyCreatedRef.current) return
      const el = containerRef.current
      if (el && (el.clientWidth === 0 || el.clientHeight === 0)) return
      if (resizeTimerRef.current) clearTimeout(resizeTimerRef.current)
      resizeTimerRef.current = setTimeout(() => fitTerminal(), 50)
    })

    observer.observe(containerRef.current)
    return () => {
      observer.disconnect()
      if (resizeTimerRef.current) clearTimeout(resizeTimerRef.current)
      endScaleBridge()
    }
  }, [visible, fitTerminal, updateScaleBridge, endScaleBridge])




  useEffect(() => {
    const term = termRef.current
    if (!term) return

    term.options.fontFamily = `'${fontFamily}', Consolas, 'Courier New', monospace`
    term.options.fontSize = fontSize
    term.options.cursorBlink = cursorBlink
    term.options.cursorStyle = cursorStyle
    term.options.theme = getThemeColors(theme, customThemes).terminal
  }, [fontFamily, fontSize, cursorBlink, cursorStyle, theme, customThemes])


  useEffect(() => {
    if (!termRef.current) return
    setTimeout(() => fitTerminal(), 20)
  }, [fontFamily, fontSize, fitTerminal])

  return (
    <div
      ref={containerRef}
      className={styles.pane}
      style={{ opacity: opacity < 1 ? opacity : 1 }}
    >
      {!hasData && visible && <div className={styles.bootShimmer} aria-hidden="true" />}
      {visible && reconnectSsh && (
        <button type="button" className={styles.reconnectSsh} onClick={reconnectSsh}>Reconnect SSH</button>
      )}
      <IipOverlay
        items={iipItems.map((item) => {
          void iipScrollTick

          const viewportY = termForIipRef.current?.buffer.active.viewportY ?? 0
          return { ...item, row: item.bufferY - viewportY }
        })}
        cell={cellSize}
        originX={0}
        originY={0}
      />
      <OmpHistoryScrollbar sessionId={session.id} />
    </div>
  )
}
