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
  const addon = { _renderer: { _charAtlas: atlas } } as unknown as WebglAddon
  return { addon, atlas }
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
    const repair = vi.fn()
    startWebglAtlasGuard({} as unknown as WebglAddon, repair)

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