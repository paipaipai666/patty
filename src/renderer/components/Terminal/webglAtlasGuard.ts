import type { WebglAddon } from '@xterm/addon-webgl'

const REPAIR_SETTLE_FRAMES = 2

interface AtlasInternals {
  _requestClearModel?: boolean
}

function readAtlas(addon: WebglAddon): AtlasInternals | undefined {
  return (addon as unknown as { _renderer?: { _charAtlas?: AtlasInternals } })._renderer?._charAtlas
}

export function startWebglAtlasGuard(addon: WebglAddon, repair: () => void): () => void {
  let frame = 0
  let settleFrames = 0
  const tick = () => {
    frame = requestAnimationFrame(tick)
    const atlas = readAtlas(addon)
    if (!atlas) return
    if (settleFrames > 0) {
      settleFrames -= 1
      if (settleFrames === 0) atlas._requestClearModel = false
      return
    }
    if (atlas._requestClearModel) {
      settleFrames = REPAIR_SETTLE_FRAMES
      repair()
    }
  }
  frame = requestAnimationFrame(tick)
  return () => cancelAnimationFrame(frame)
}