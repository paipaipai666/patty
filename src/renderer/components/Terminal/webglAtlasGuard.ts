import type { WebglAddon } from '@xterm/addon-webgl'

const REPAIR_SETTLE_FRAMES = 2

interface AtlasInternals {
  _requestClearModel?: boolean
}

function readAtlas(addon: WebglAddon): AtlasInternals | undefined {
  return (addon as unknown as { _renderer?: { _charAtlas?: AtlasInternals } })._renderer?._charAtlas
}

export function startWebglAtlasGuard(addon: WebglAddon, repair: () => void): () => void {
  let frame: number | undefined
  let stopped = false

  const check = () => {
    frame = undefined
    const atlas = readAtlas(addon)
    if (stopped || !atlas?._requestClearModel) return
    let remaining = REPAIR_SETTLE_FRAMES
    const settle = () => {
      frame = undefined
      if (stopped || readAtlas(addon) !== atlas) return
      if (--remaining > 0) frame = requestAnimationFrame(settle)
      else atlas._requestClearModel = false
    }
    frame = requestAnimationFrame(settle)
    repair()
  }

  const schedule = () => {
    if (stopped) return
    if (frame !== undefined) cancelAnimationFrame(frame)
    frame = requestAnimationFrame(check)
  }
  const changed = addon.onChangeTextureAtlas(schedule)
  const added = addon.onAddTextureAtlasCanvas(schedule)
  if (readAtlas(addon)?._requestClearModel) schedule()
  return () => {
    stopped = true
    changed.dispose()
    added.dispose()
    if (frame !== undefined) cancelAnimationFrame(frame)
  }
}