import { useEffect, useRef, useCallback, useState } from 'react'
import { Terminal, type ITerminalOptions } from '@xterm/xterm'
import { invoke } from '@tauri-apps/api/core'
import { FitAddon } from '@xterm/addon-fit'
import { WebLinksAddon } from '@xterm/addon-web-links'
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
import { captureIipSlots, createIipStreamExtractor, fitIipToCells } from './iipParser'
import type { CellSize, IipImage } from './iipParser'
import {
  buildSlotEraseSequence,
  commitIipPlacement,
  FALLBACK_CELL_SIZE,
  hasLiveSlot,
  isStaleIipGeneration,
  liveSlotRow,
  readCellSize,
  reflowIipSlots,
  resolveAnchor,
  type IipOverlayItem
} from './iipAnchor'
import { IipOverlay } from './IipOverlay'
import { OmpHistoryScrollbar } from './OmpHistoryScrollbar'
import { registerOsc7Handler } from '../../utils/osc7Handler'
import { registerOmpFrameObserver } from '../../utils/ompFrameObserver'
import { PaneProbe, panes as benchmarkPanes } from '../../benchmark/probe'
import type { PtyResult } from '../../api'
import { markShellReady, markTerminalOpen } from '../../utils/shellReadiness'
import { createPtyResizeQueue } from './ptyResizeQueue'
import { terminalOutputScheduler } from './outputScheduler'
import { createTerminalRenderer } from './terminalRenderer'

interface TerminalPaneProps {
  session: TerminalSession

                                                                              
  visible: boolean
  onUsed?: (id: string) => void
}

const SSH_TRANSPORT_LOST = -1
const SSH_RECONNECT_DELAYS = [1000, 2000, 4000]
const LOCAL_RESTART_DELAYS = [500, 1000, 2000, 4000, 8000]
const STABLE_SESSION_MS = 30000

const perfEnabled = (window as any).terminalAPI?.perfEnabled === true


export function TerminalPane({ session, visible, onUsed }: TerminalPaneProps) {
  const visibleRef = useRef(visible)
  visibleRef.current = visible
  const outputLaneRef = useRef<ReturnType<typeof terminalOutputScheduler.open> | null>(null)
  const containerRef = useRef<HTMLDivElement>(null)
  const termRef = useRef<Terminal | null>(null)
  const navigationObserverRef = useRef<ReturnType<typeof registerOmpFrameObserver> | null>(null)
  const fitAddonRef = useRef<FitAddon | null>(null)
  const ptyResizeRef = useRef<ReturnType<typeof createPtyResizeQueue> | null>(null)
  const rendererRef = useRef<ReturnType<typeof createTerminalRenderer> | null>(null)
  const ptyCreatedRef = useRef(false)

  const sessionRef = useRef(session)
  sessionRef.current = session
  const onUsedRef = useRef(onUsed)
  onUsedRef.current = onUsed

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
  const pendingMarkers = useRef(new Set<NonNullable<IipOverlayItem['marker']>>())
  const replaceImages = useCallback((items: IipOverlayItem[]) => {
    const retained = new Set(items.map(item => item.marker))
    for (const { marker } of iipItemsRef.current) {
      if (marker && !retained.has(marker)) marker.dispose()
    }
    iipItemsRef.current = items
    setIipItems(items)
  }, [])
  const releaseImages = useCallback(() => {
    for (const marker of pendingMarkers.current) marker.dispose()
    pendingMarkers.current.clear()
    for (const item of iipItemsRef.current) item.marker?.dispose()
    iipItemsRef.current = []
  }, [])
  const hasIipItems = iipItems.length > 0
  useEffect(() => {
    const term = termForIipRef.current
    if (!term || !hasIipItems) return
    let raf = 0
    let resized = false
    let previousLength = term.buffer.active.length
    let previousBuffer = term.buffer.active
    const misses = new WeakMap<IipOverlayItem, number>()
    const schedule = () => {
      if (!raf) raf = requestAnimationFrame(check)
    }
    const check = () => {
      raf = 0
      const buf = term.buffer.active
      const reset = previousBuffer === buf && buf.length < previousLength
      previousLength = buf.length
      previousBuffer = buf
      const items = resized ? reflowIipSlots(term, iipItemsRef.current) : iipItemsRef.current
      resized = false
      const kept = items.filter(item => {
        if (item.buffer !== buf) return item.buffer?.type === 'normal' && !item.marker?.isDisposed
        if (!item.fromSlot) return !reset
        if (item.marker?.isDisposed) return false
        if (hasLiveSlot(item)) {
          misses.delete(item)
          return true
        }
        const count = (misses.get(item) ?? 0) + 1
        if (count >= 3) return false
        misses.set(item, count)
        schedule()
        return true
      })
      if (items !== iipItemsRef.current || kept.length !== items.length) replaceImages(kept)
    }
    const refresh = () => {
      const debug = window as unknown as { __iipLiveBaseY?: number; __iipTick?: number }
      debug.__iipLiveBaseY = term.buffer.active.baseY
      debug.__iipTick = Date.now()
      schedule()
      setIipScrollTick(t => t + 1)
    }
    const resize = () => {
      resized = true
      refresh()
    }
    const subscriptions = [
      term.onWriteParsed?.(schedule), term.onScroll(refresh),
      term.onResize?.(resize), term.buffer.onBufferChange?.(resize)
    ]
    const vp = term.element?.querySelector('.xterm-viewport')
    vp?.addEventListener('scroll', refresh, { passive: true })
    refresh()
    return () => {
      cancelAnimationFrame(raf)
      for (const sub of subscriptions) sub?.dispose()
      vp?.removeEventListener('scroll', refresh)
    }
  }, [hasIipItems, replaceImages, session.id])



     
  const placeIipImage = (term: Terminal, image: IipImage, snapshot: ReturnType<typeof captureIipSlots>) => {
    const key =
      image.payloadBase64.length +
      ':' +
      image.payloadBase64.slice(0, 32) +
      ':' +
      image.payloadBase64.slice(-32)

    const generation = ptyGenerationRef.current
    const buf = term.buffer.active

    const initial = snapshot.hits.get(image.slot)
    const marker = initial && buf.type === 'normal' ? term.registerMarker(initial.row - snapshot.cursorAbs) : undefined
    if (marker) pendingMarkers.current.add(marker)
    const finishDecode = () => {
      const row = marker?.line
      if (marker) pendingMarkers.current.delete(marker)
      marker?.dispose()
      if (row === -1 || termForIipRef.current !== term ||
          isStaleIipGeneration(generation, ptyGenerationRef.current) || term.buffer.active !== buf) return
      if (!initial || buf.getLine(initial.row)?.getCell(initial.col)?.getChars() === image.slot) return snapshot
      const moved = captureIipSlots(buf, [image], row ?? 0)
      return moved.hits.has(image.slot) ? moved : undefined
    }
    const el = new Image()
    el.onload = () => {
      const placement = finishDecode()
      if (!placement) return
      const { hits, lines, cursorAbs } = placement
      const hit = hits.get(image.slot) ?? null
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
      replaceImages(
        commitIipPlacement(
          iipItemsRef.current,
          {
            buffer: buf,
            marker: hit && buf.type === 'normal' ? term.registerMarker(hit.row - buf.baseY - buf.cursorY) : undefined,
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
          hasLiveSlot
        )
      )
    }
    el.onerror = () => {
      const hit = finishDecode()?.hits.get(image.slot)
      if (!hit) return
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
  const [restart, setRestart] = useState<(() => void) | null>(null)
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


    if (perfEnabled) perfMark('terminal:webgl-init')
    const renderer = createTerminalRenderer(term, container)
    rendererRef.current = renderer
    renderer.setVisible(visible)
    if (perfEnabled) perfMeasure('terminal:webgl-init', 'terminal:webgl-init')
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


    const probe = import.meta.env.MODE === 'benchmark' ? new PaneProbe(term, () => visibleRef.current) : null
    if (probe) benchmarkPanes.set(session.id, probe)
    let runningShell = session.shell
    const osc7Disposable = registerOsc7Handler(term, session.id, (id, cwd) => {
      if (probe && !probe.readyAt) probe.readyAt = performance.now()
      updateCwd(id, cwd)
      markShellReady(id, runningShell)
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


    const extractImages = createIipStreamExtractor()
    let effectDisposed = false
    let retries = 0
    const offerRestart = () => setRestart(() => () => {
      retries = 0
      startPty()
      term.focus()
    })
    const startPty = () => {
      setRestart(null)
      if (retryTimerRef.current) {
        clearTimeout(retryTimerRef.current)
        retryTimerRef.current = null
      }
      cleanupDataRef.current?.()
      cleanupExitRef.current?.()
      if (perfEnabled) perfMark('terminal:create-session-ipc-start')
      const generation = ++ptyGenerationRef.current
      extractImages.discardPending()
      releaseImages()
      setIipItems([])


      const current = () => !effectDisposed && generation === ptyGenerationRef.current
      const live = useSessionStore.getState().sessions?.find((s) => s.id === session.id) ?? sessionRef.current
      const createdSize = { cols: term.cols, rows: term.rows }
      let started = false
      let connectedAt = 0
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
        const extracted = extractImages(data)
        const before = extracted.images.length ? term.buffer.active : undefined
        const start = before?.type === 'normal' && before.baseY > 0 ? term.registerMarker(-before.cursorY) : undefined
        const placeAll = () => {
          const firstRow = start && !start.isDisposed ? start.line : 0
          start?.dispose()
          if (!current()) return
          if (extracted.images.length) {
            const buf = term.buffer.active
            const snapshot = captureIipSlots(buf, extracted.images, buf === before ? firstRow : 0)
            for (const image of extracted.images) placeIipImage(term, image, snapshot)
          }
          consumed?.()
        }
        if (extracted.out || consumed) term.write(extracted.out, placeAll)
        else placeAll()
      }
      const finish = () => {
        if (!ptyCreatedRef.current) return
        ptyCreatedRef.current = false
        updatePid(session.id, 0)
        ptyResizeRef.current?.reset(null)
        setHasData(true)
        term.write('\r\n\x1b[90m[Process exited]\x1b[0m\r\n')
        if (Date.now() - connectedAt >= STABLE_SESSION_MS) retries = 0
        const delay = LOCAL_RESTART_DELAYS[retries++]
        if (delay === undefined) {
          term.write('\x1b[90m[Auto-restart limit reached]\x1b[0m\r\n')
          offerRestart()
          return
        }
        retryTimerRef.current = setTimeout(startPty, delay)
      }
      const finishSsh = (exitCode: number) => {
        ptyCreatedRef.current = false
        updatePid(session.id, 0)
        ptyResizeRef.current?.reset(null)
        setHasData(true)
        if (exitCode !== SSH_TRANSPORT_LOST) {
          term.write(`\r\n\x1b[90m[SSH session ended (exit code ${exitCode})]\x1b[0m\r\n`)
          offerRestart()
          return
        }
        if (Date.now() - connectedAt >= STABLE_SESSION_MS) retries = 0
        const delay = SSH_RECONNECT_DELAYS[retries++]
        if (delay === undefined) {
          term.write('\r\n\x1b[90m[SSH connection lost. Auto-reconnect limit reached.]\x1b[0m\r\n')
          offerRestart()
          return
        }
        term.write(`\r\n\x1b[90m[SSH connection lost. Reconnecting in ${delay / 1000}s…]\x1b[0m\r\n`)
        retryTimerRef.current = setTimeout(startPty, delay)
      }
      const ready = (result: PtyResult) => {
        if (!current()) return
        if (perfEnabled) perfMeasure('terminal:create-session-ipc', 'terminal:create-session-ipc-start')
        if (result.success && result.pid) {
          runningShell = result.resolvedShell?.kind ?? live.shell
          updatePid(session.id, result.pid, result.resolvedShell)
          if (result.windowsPty) term.options.windowsPty = result.windowsPty
          ptyResizeRef.current?.reset(createdSize)
          ptyResizeRef.current?.request({ cols: term.cols, rows: term.rows })
          ptyCreatedRef.current = true
          connectedAt = Date.now()
          if (live.ssh) sshWasConnected = true
        }
        started = true
        for (const action of pending.splice(0)) action()
        if (!result.success || !result.pid) {
          const message = result.error ?? 'unknown error'
          offerRestart()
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
      if (isComposing) unblockTextareaStyles()
      textarea?.removeEventListener('compositionstart', onCompositionStart)
      textarea?.removeEventListener('compositionend', onCompositionEnd)
      cleanupDataRef.current?.()
      cleanupExitRef.current?.()
      if (probe) {
        probe.dispose()
        benchmarkPanes.delete(session.id)
      }
      rendererRef.current = null
      renderer.dispose()
      ptyResizeRef.current?.dispose()
      ptyResizeRef.current = null
      releaseImages()
      term.dispose()
      termRef.current = null
      termForIipRef.current = null
      fitAddonRef.current = null
    }
  }, [session.id])



  useEffect(() => {
    outputLaneRef.current?.setVisible(visible)
    rendererRef.current?.setVisible(visible)
  }, [visible])



  useEffect(() => {
    if (visible) {
      navigationObserverRef.current?.refresh()

      const timer = setTimeout(() => fitTerminal(!ptyCreatedRef.current), 10)
      return () => clearTimeout(timer)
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
    const timer = setTimeout(() => fitTerminal(), 20)
    return () => clearTimeout(timer)
  }, [fontFamily, fontSize, fitTerminal])

  return (
    <div
      ref={containerRef}
      className={styles.pane}
      style={{ opacity: opacity < 1 ? opacity : 1 }}
    >
      {!hasData && visible && <div className={styles.bootShimmer} aria-hidden="true" />}
      {visible && restart && (
        <button type="button" className={styles.reconnectSsh} onClick={restart}>{session.ssh ? 'Reconnect SSH' : 'Restart terminal'}</button>
      )}
      <IipOverlay
        items={iipItems.filter(item => item.buffer === termForIipRef.current?.buffer.active && !item.marker?.isDisposed).map(item => {
          void iipScrollTick
          const viewportY = item.buffer?.viewportY ?? 0
          return { ...item, row: item.bufferY + liveSlotRow(item) - item.slotRow - viewportY }
        })}
        cell={cellSize}
        originX={0}
        originY={0}
      />
      <OmpHistoryScrollbar sessionId={session.id} />
    </div>
  )
}
