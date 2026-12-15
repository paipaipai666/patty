import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import ts from 'typescript'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Cdp, sleep, waitForPageTarget } from './cdp.mjs'

const ATLAS_PAGE_SOFT_LIMIT = 12
const ATLAS_CHECK_INTERVAL_MS = 2000
const MAX_FEEDS = Number(process.env.PATTY_ATLAS_FEEDS ?? 400)
const MERGE_ATTEMPTS = Number(process.env.PATTY_ATLAS_ATTEMPTS ?? 10)
const IDLE_WINDOW_MS = Number(process.env.PATTY_ATLAS_IDLE_MS ?? 400)
const GUARD_MODE = process.env.PATTY_ATLAS_GUARD === 'legacy' ? 'legacy' : 'production'
const REPAIR_ENABLED = process.env.PATTY_ATLAS_REPAIR !== '0'

const executable = process.env.PATTY_VISUAL_BROWSER || [
  'C:/Program Files/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe'
].find(existsSync)
assert.ok(executable && existsSync(executable), 'Set PATTY_VISUAL_BROWSER to a Chromium browser executable')

const assetPaths = {
  '/xterm.js': 'node_modules/@xterm/xterm/lib/xterm.js',
  '/xterm.css': 'node_modules/@xterm/xterm/css/xterm.css',
  '/addon-webgl.js': 'node_modules/@xterm/addon-webgl/lib/addon-webgl.js'
}

const guardSource = ts.transpileModule(readFileSync('src/renderer/components/Terminal/webglAtlasGuard.ts', 'utf8'), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 }
}).outputText

const probePage = `<!doctype html><html><head><meta charset="utf-8">
<link rel="stylesheet" href="/xterm.css">
<style>html,body{margin:0;background:#0b0b0f}#panes{padding:8px;width:max-content}</style>
</head><body><div id="panes"><div id="pane"></div><div id="peer"></div></div>
<script src="/xterm.js"></script>
<script src="/addon-webgl.js"></script>
<script>
const term = new Terminal({ cols: 88, rows: 24, fontSize: 13, fontFamily: 'Consolas, monospace', theme: { background: '#101014', foreground: '#e6e6e6' }, scrollback: 2000 })
term.open(document.getElementById('pane'))
const addon = new window.WebglAddon.WebglAddon()
term.loadAddon(addon)
const atlas = addon._renderer._charAtlas
const guardMode = '${GUARD_MODE}'
const repairEnabled = ${REPAIR_ENABLED ? 'true' : 'false'}
const mergeThreshold = Math.max(4, atlas.constructor.maxAtlasPages || 16)
if (guardMode === 'legacy') setInterval(() => { if (atlas.pages.length >= ${ATLAS_PAGE_SOFT_LIMIT}) addon.clearTextureAtlas() }, ${ATLAS_CHECK_INTERVAL_MS})
const peer = new Terminal({ cols: 88, rows: 3, fontSize: 13, fontFamily: 'Consolas, monospace', theme: { background: '#101014', foreground: '#e6e6e6' } })
peer.open(document.getElementById('peer'))
const peerAddon = new window.WebglAddon.WebglAddon()
peer.loadAddon(peerAddon)
const shared = peerAddon._renderer._charAtlas === atlas
const exports = {}
${guardSource}
let repairs = 0
let peerRepairs = 0
if (guardMode === 'production' && repairEnabled) {
  exports.startWebglAtlasGuard(addon, () => { repairs++; term.refresh(0, term.rows - 1) })
  exports.startWebglAtlasGuard(peerAddon, () => { peerRepairs++; peer.refresh(0, peer.rows - 1) })
}
let codePoint = 0x4e00
const filler = ['あいうえおかきくけこさしすせそたちつてとなにぬねの漢字日本語端末表示確認abcXYZ0123', '█▓▒░▀▄▌▐│─┼├┤┬┴┌┐└┘╔╗╚╝║═╠╣╦╩╬αβγδεζηθικλμνξοπρστυφχψω', '😀😁😂🤣😃😄😅😆😉😊😋😎😍😘🥰😗😙😚🙂🤗🤔😐😑😶🙄😏😣😥😮']
const random = n => Math.floor(Math.random() * n)
const freshLine = width => {
  const pool = filler[random(filler.length)]
  let text = ''
  for (let index = 0; index < width; index++) {
    if (Math.random() < 0.55) text += String.fromCharCode(codePoint++)
    else text += pool[random(pool.length)]
  }
  return text
}
window.probe = {
  stats() { return { pages: atlas.pages.length, latched: atlas.beginFrame(), threshold: mergeThreshold, repairs, peerRepairs, shared, widths: atlas.pages.map(page => page.canvas.width) } },
  async setup() {
    await new Promise(resolve => peer.write('Shared terminal 你好 ● ▓ 中日文 abcXYZ', resolve))
    const lines = Array.from({ length: 24 }, () => freshLine(88))
    await new Promise(resolve => term.write('\\x1b[0m\\x1b[H' + lines.map((line, row) => '\\x1b[3' + (row % 7 + 1) + 'm' + line).join('\\r\\n') + '\\x1b[0m', resolve))
    await new Promise(resolve => requestAnimationFrame(resolve))
    return window.probe.stats()
  },
  async feed() {
    const lines = Array.from({ length: 6 }, () => freshLine(88))
    await new Promise(resolve => term.write('\\x1b[0m\\x1b[18;1H' + lines.map((line, row) => '\\x1b[3' + (row % 7 + 1) + 'm' + line).join('\\r\\n') + '\\x1b[0m', resolve))
    await new Promise(resolve => requestAnimationFrame(resolve))
    return window.probe.stats()
  },
  refresh() { term.refresh(0, term.rows - 1); peer.refresh(0, peer.rows - 1) }
}
window.__probeReady = true
</script></body></html>`

const server = createServer((request, response) => {
  const path = (request.url || '/').split('?')[0]
  if (path === '/') {
    response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
    response.end(probePage)
    return
  }
  const asset = assetPaths[path]
  if (!asset) {
    response.writeHead(404)
    response.end()
    return
  }
  response.writeHead(200, { 'content-type': path.endsWith('.css') ? 'text/css' : 'text/javascript' })
  response.end(readFileSync(asset))
})
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
const pageUrl = `http://127.0.0.1:${server.address().port}/`
const profile = mkdtempSync(join(tmpdir(), 'patty-atlas-'))
const browser = spawn(executable, [
  '--headless=new',
  '--use-angle=d3d11',
  '--remote-debugging-port=0',
  `--user-data-dir=${profile}`,
  '--no-first-run',
  '--no-default-browser-check',
  '--hide-scrollbars',
  '--window-size=900,600',
  pageUrl
], { stdio: 'ignore', windowsHide: true })

let cdp
try {
  const portFile = join(profile, 'DevToolsActivePort')
  const deadline = Date.now() + 20000
  while (!existsSync(portFile) && Date.now() < deadline) await sleep(100)
  assert.ok(existsSync(portFile), 'Chromium did not publish a devtools port')
  const devtoolsPort = Number(readFileSync(portFile, 'utf8').split('\n')[0])
  const target = await waitForPageTarget(devtoolsPort, 10000)
  cdp = await Cdp.connect(target.webSocketDebuggerUrl)
  cdp.on('Runtime.exceptionThrown', event => {
    console.error('page exception:', event.exceptionDetails.exception?.description ?? event.exceptionDetails.text)
  })
  await cdp.send('Runtime.enable')
  await cdp.waitFor('window.__probeReady === true && window.probe', 15000)

  const capture = async () => {
    const clip = await cdp.evaluate(`(() => { const rect = document.querySelector('#panes').getBoundingClientRect(); return { x: rect.x, y: rect.y, width: rect.width, height: rect.height, scale: 1 } })()`)
    return (await cdp.send('Page.captureScreenshot', { format: 'png', clip })).data
  }
  const compare = (first, second) => cdp.evaluate(`(async () => {
    const decode = async data => {
      const bitmap = await createImageBitmap(await (await fetch('data:image/png;base64,' + data)).blob())
      const canvas = new OffscreenCanvas(bitmap.width, bitmap.height)
      const context = canvas.getContext('2d')
      context.drawImage(bitmap, 0, 0)
      const pixels = context.getImageData(0, 0, bitmap.width, bitmap.height)
      bitmap.close()
      return pixels
    }
    const [left, right] = await Promise.all(${JSON.stringify([first, second])}.map(decode))
    let differing = 0, top = left.height, bottom = -1
    for (let index = 0; index < left.data.length; index += 4) {
      let delta = 0
      for (let channel = 0; channel < 3; channel++) delta = Math.max(delta, Math.abs(left.data[index + channel] - right.data[index + channel]))
      if (delta >= 24) {
        differing++
        const row = Math.floor(index / 4 / left.width)
        top = Math.min(top, row)
        bottom = Math.max(bottom, row)
      }
    }
    return { differing, band: bottom < 0 ? null : [top, bottom] }
  })()`)

  const observed = []
  let tail = null
  for (let attempt = 1; attempt <= MERGE_ATTEMPTS; attempt++) {
    if (attempt > 1) {
      await cdp.send('Page.navigate', { url: pageUrl })
      await cdp.waitFor('window.__probeReady === true && window.probe', 15000)
    }
    let feeds = 0
    let stats = await cdp.evaluate('window.probe.setup()')
    assert.equal(stats.shared, true, 'terminals must share the same texture atlas')
    let previousPages = stats.pages
    while (feeds < MAX_FEEDS) {
      stats = await cdp.evaluate('window.probe.feed()')
      feeds++
      tail = stats
      if (stats.latched || stats.pages < previousPages) break
      previousPages = stats.pages
    }
    if (!stats.latched && stats.pages >= previousPages) continue
    let settled = stats
    for (let poll = 0; poll < 20 && settled.latched; poll++) {
      await sleep(50)
      settled = await cdp.evaluate('window.probe.stats()')
    }
    await sleep(IDLE_WINDOW_MS)
    const idle = await capture()
    await cdp.evaluate('window.probe.refresh()')
    await sleep(300)
    const repainted = await capture()
    const delta = await compare(idle, repainted)
    observed.push({
      attempt,
      feeds,
      pages: stats.pages,
      wide: stats.widths.some(width => width > 512),
      latched: settled.latched,
      repairs: settled.repairs,
      peerRepairs: settled.peerRepairs,
      ...delta
    })
    if (process.env.PATTY_ATLAS_DEBUG) console.log('merge observed', JSON.stringify(observed[observed.length - 1]))
  }

  if (observed.length === 0) {
    assert.ok(
      tail && tail.pages < tail.threshold,
      `atlas reached ${tail?.pages} pages with no merge observed, at or past the ${tail?.threshold}-page merge gate`
    )
    console.log(`atlas stayed below the ${tail.threshold}-page merge gate (${tail.pages} pages) across ${MERGE_ATTEMPTS} attempts of ${MAX_FEEDS} feeds`)
  } else {
    const latched = observed.filter(entry => entry.latched || entry.repairs < 1 || entry.peerRepairs < 1)
    assert.deepEqual(
      latched,
      [],
      `atlas stayed latched into a full rebuild after merging: ${latched.map(entry => `attempt ${entry.attempt} reported latched=${entry.latched} repairs=${entry.repairs} after ${entry.feeds} feeds`).join('; ')}`
    )
    const stale = observed.filter(entry => entry.differing > 0)
    assert.deepEqual(
      stale,
      [],
      `terminal kept a stale frame after the texture atlas merged: ${stale.map(entry => `attempt ${entry.attempt} left ${entry.differing} pixels differing from a full repaint in rows ${JSON.stringify(entry.band)}`).join('; ')}`
    )
    console.log(`atlas repaired ${observed.length} merges (${observed.map(entry => entry.feeds).join('/')} feeds) and stayed repaint-exact`)
  }
} finally {
  cdp?.close()
  if (browser.exitCode === null && browser.signalCode === null) {
    await new Promise(resolve => {
      browser.once('exit', resolve)
      browser.kill()
    })
  }
  server.close()
  rmSync(profile, { recursive: true, force: true, maxRetries: 12, retryDelay: 150 })
}