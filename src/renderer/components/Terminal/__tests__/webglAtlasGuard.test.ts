import { describe, expect, it, vi } from 'vitest'
import type { WebglAddon } from '@xterm/addon-webgl'
import { startWebglAtlasGuard } from '../webglAtlasGuard'

type FrameCallback = () => void

let frames: Array<{ id: number; callback: FrameCallback }> = []
let nextFrameId = 1

const stubFrames = () => {
  frames = []
  nextFrameId = 1
  globalThis.requestAnimationFrame = ((callback: FrameCallback) => {
    const id = nextFrameId++
    frames.push({ id, callback })
    return id
  }) as typeof requestAnimationFrame
  globalThis.cancelAnimationFrame = ((id: number) => {
    frames = frames.filter(frame => frame.id !== id)
  }) as typeof cancelAnimationFrame
}

const tick = (count = 1) => {
  for (let index = 0; index < count; index += 1) {
    const batch = frames
    frames = []
    for (const frame of batch) frame.callback()
  }
}

const makeAddon = (latched = false) => {
  const atlas = { _requestClearModel: latched }
  const listeners = { add: new Set<() => void>(), change: new Set<() => void>() }
  const subscribe = (event: keyof typeof listeners) => (callback: () => void) => {
    listeners[event].add(callback)
    return { dispose: () => listeners[event].delete(callback) }
  }
  const renderer = { _charAtlas: atlas }
  const addon = {
    _renderer: renderer,
    onAddTextureAtlasCanvas: subscribe('add'),
    onChangeTextureAtlas: subscribe('change')
  } as unknown as WebglAddon
  const emit = (event: keyof typeof listeners) => listeners[event].forEach(listener => listener())
  return { addon, atlas, renderer, emit, listeners }
}

describe('startWebglAtlasGuard', () => {
  it('repairs a merged atlas once and then restores incremental rendering', () => {
    stubFrames()
    const { addon, atlas } = makeAddon(true)
    const repair = vi.fn()
    startWebglAtlasGuard(addon, repair)

    tick()
    expect(repair).toHaveBeenCalledTimes(1)

    tick()
    expect(atlas._requestClearModel).toBe(true)
    expect(repair).toHaveBeenCalledTimes(1)

    tick(2)
    expect(atlas._requestClearModel).toBe(false)
    expect(repair).toHaveBeenCalledTimes(1)

    tick(3)
    expect(repair).toHaveBeenCalledTimes(1)
  })

  it('sleeps between events and coalesces the two page additions of a merge', () => {
    stubFrames()
    const { addon, atlas, emit } = makeAddon()
    const repair = vi.fn()
    const stop = startWebglAtlasGuard(addon, repair)
    expect(frames).toHaveLength(0)
    emit('add')
    tick()
    expect(frames).toHaveLength(0)
    expect(repair).not.toHaveBeenCalled()
    atlas._requestClearModel = true
    emit('add')
    emit('add')
    expect(frames).toHaveLength(1)
    tick(3)
    expect(repair).toHaveBeenCalledOnce()
    expect(atlas._requestClearModel).toBe(false)
    expect(frames).toHaveLength(0)
    stop()
  })

  it('redraws every renderer sharing a merged atlas and handles a second merge during repair', () => {
    stubFrames()
    const a = makeAddon()
    const b = makeAddon()
    b.renderer._charAtlas = a.atlas
    const first = vi.fn(), second = vi.fn()
    const stopA = startWebglAtlasGuard(a.addon, first)
    const stopB = startWebglAtlasGuard(b.addon, second)
    a.atlas._requestClearModel = true
    a.emit('add')
    b.emit('add')
    tick(2)
    a.emit('add')
    b.emit('add')
    tick()
    expect(first).toHaveBeenCalledTimes(2)
    expect(second).toHaveBeenCalledTimes(2)
    expect(a.atlas._requestClearModel).toBe(true)
    tick(2)
    expect(a.atlas._requestClearModel).toBe(false)
    expect(frames).toHaveLength(0)
    stopA()
    stopB()
  })

  it('reads the replacement after the change event and never clears it for an old repair', () => {
    stubFrames()
    const { addon, renderer, emit, listeners } = makeAddon(true)
    const repair = vi.fn()
    const stop = startWebglAtlasGuard(addon, repair)
    tick()
    emit('change')
    renderer._charAtlas = { _requestClearModel: true }
    tick(2)
    expect(repair).toHaveBeenCalledTimes(2)
    expect(renderer._charAtlas._requestClearModel).toBe(true)
    stop()
    expect(listeners.add.size + listeners.change.size).toBe(0)
    emit('add')
    expect(frames).toHaveLength(0)
  })

  it('leaves an incremental atlas alone', () => {
    stubFrames()
    const { addon } = makeAddon(false)
    const repair = vi.fn()
    startWebglAtlasGuard(addon, repair)

    tick(5)
    expect(repair).not.toHaveBeenCalled()
  })

  it('ignores an addon without an atlas', () => {
    stubFrames()
    const { addon } = makeAddon()
    const repair = vi.fn()
    startWebglAtlasGuard({ ...addon, _renderer: undefined } as unknown as WebglAddon, repair)

    tick(5)
    expect(repair).not.toHaveBeenCalled()
  })

  it('stops checking after dispose', () => {
    stubFrames()
    const { addon, atlas } = makeAddon(false)
    const repair = vi.fn()
    const stop = startWebglAtlasGuard(addon, repair)
    stop()
    atlas._requestClearModel = true

    tick(5)
    expect(repair).not.toHaveBeenCalled()
    expect(frames).toHaveLength(0)
  })
})