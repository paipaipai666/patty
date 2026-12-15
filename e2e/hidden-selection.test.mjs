import assert from 'node:assert/strict'
import { launchApp } from './harness.mjs'
import { sleep } from './cdp.mjs'

const ids = ['writer', 'reader']
const state = {
  sessions: ids.map(id => ({ id, title: id, color: 'blue', shell: 'cmd', createdAt: 1, cwd: '', collectionId: null })),
  collections: [], activeSessionId: ids[0], sidebarVisible: true, sidebarWidth: 264,
  activeWorkspaceId: 'ws-writer',
  workspaces: ids.map(id => ({
    id: `ws-${id}`, name: id, collectionId: null, focusedPaneId: `pane-${id}`,
    paneTree: { id: `pane-${id}`, type: 'leaf', sessionId: id }
  }))
}

const app = await launchApp({ state, settings: {
  defaultShell: 'cmd', cursorBlink: false, desktopNotifications: false,
  notifications: { claudeCode: false, openCode: false, codex: false, ohMyPi: false, qwenCode: false, copilotCli: false }
} })
const { cdp } = app
const writer = `document.querySelector('[data-pane-id="pane-writer"] .xterm')`
const show = async id => {
  const item = `document.querySelector('[data-tree-id="session:${id}"]')`
  await cdp.waitFor(item)
  await cdp.evaluate(`${item}.click()`)
  await cdp.waitFor(`document.querySelector('[data-pane-id="pane-${id}"] .xterm')?.getClientRects().length`)
}
const frames = () => cdp.evaluate('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve(true))))')

try {
  await show('writer')
  await cdp.waitFor(`window.__PATTY_OMP_VERIFY__?.snapshot('writer')?.lines.some(line => line.includes('>'))`)
  await show('reader')
  await cdp.waitFor(`${writer}?.querySelector('.xterm-rows') && !${writer}.getClientRects().length`)
  await frames()
  await cdp.evaluate(`(() => {
    const rows = ${writer}.querySelector('.xterm-rows')
    window.hiddenRowChanges = 0
    window.rowObserver = new MutationObserver(records => { window.hiddenRowChanges += records.length })
    window.rowObserver.observe(rows, { childList: true, subtree: true, characterData: true })
    window.terminalAPI.write('writer', 'for /l %i in (1,1,300) do @echo hidden-line-%i\\r')
  })()`)
  await cdp.waitFor(`window.__PATTY_OMP_VERIFY__.contains('writer', 'hidden-line-300')`)
  await frames()
  const changes = await cdp.evaluate('window.rowObserver.disconnect(); window.hiddenRowChanges')
  await show('writer')
  await frames()
  const lines = await cdp.evaluate(`window.__PATTY_OMP_VERIFY__.snapshot('writer').lines`)
  assert.ok(lines.some(line => line.trim() === 'hidden-line-300'))
  assert.equal(changes, 0, 'Scrolling a hidden terminal rebuilt its DOM rows')
  console.log(JSON.stringify({ changes, lastLine: 'hidden-line-300' }))
} finally {
  await cdp.evaluate('window.terminalAPI.windowClose()').catch(() => {})
  await sleep(1800)
  await app.close()
}
