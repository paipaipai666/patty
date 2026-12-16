import assert from 'node:assert/strict'
import { launchApp } from './harness.mjs'
import { sleep } from './cdp.mjs'

const ids = ['one', 'two', 'three']
const state = {
  sessions: ids.map(id => ({ id, title: id, color: 'blue', shell: 'cmd', createdAt: 1, cwd: '', collectionId: null })),
  collections: [], activeSessionId: ids[0], sidebarVisible: true, sidebarWidth: 264,
  activeWorkspaceId: 'ws-one',
  workspaces: ids.map(id => ({
    id: `ws-${id}`, name: id, collectionId: null, focusedPaneId: `pane-${id}`,
    paneTree: { id: `pane-${id}`, type: 'leaf', sessionId: id }
  }))
}

async function check(cursorBlink, keyboard = false) {
  const app = await launchApp({ state, settings: {
    defaultShell: 'cmd', cursorBlink, desktopNotifications: false,
    notifications: { claudeCode: false, openCode: false, codex: false, ohMyPi: false, qwenCode: false, copilotCli: false }
  } })
  const { cdp } = app
  try {
    for (const id of [...ids, ids[0]]) {
      const item = `document.querySelector('[data-tree-id="session:${id}"]')`
      await cdp.waitFor(item)
      await cdp.evaluate(`${item}.click()`)
      const input = `document.querySelector('[data-pane-id="pane-${id}"] .xterm-helper-textarea')`
      await cdp.waitFor(`${input}?.getClientRects().length`)
      await cdp.evaluate(`${input}.focus()`)
      await sleep(700)
    }
    const tracked = await cdp.evaluate(`(() => {
      window.terminalRoots = Array.from(document.querySelectorAll('.xterm'), element => new WeakRef(element))
      return window.terminalRoots.length
    })()`)
    assert.equal(tracked, ids.length)
    const resizeListeners = async () => {
      const { result, exceptionDetails } = await cdp.send('Runtime.evaluate', {
        expression: 'getEventListeners(window).resize?.length ?? 0',
        includeCommandLineAPI: true, returnByValue: true
      })
      assert.equal(exceptionDetails, undefined)
      return result.value
    }
    const before = await resizeListeners()
    for (const id of [...ids].reverse()) {
      const item = `document.querySelector('[data-tree-id="session:${id}"]')`
      if (keyboard) {
        await cdp.evaluate(`${item}.click()`)
        const input = `document.querySelector('[data-pane-id="pane-${id}"] .xterm-helper-textarea')`
        await cdp.waitFor(`${input}?.getClientRects().length`)
        await cdp.evaluate(`${input}.focus()`)
        await cdp.waitFor(`document.activeElement === ${input}`)
        await cdp.evaluate(`window.dispatchEvent(new KeyboardEvent('keydown', { key: 'w', code: 'KeyW', ctrlKey: true, bubbles: true, cancelable: true }))`)
      } else {
        await cdp.evaluate(`${item}.querySelector('[aria-label^="Close "]').click()`)
      }
      await cdp.waitFor(`!document.querySelector('[data-tree-id="session:${id}"]')`)
    }
    await cdp.waitFor(`!document.querySelector('.xterm')`)
    await sleep(1000)
    for (let attempt = 0; attempt < 2; attempt++) {
      await cdp.send('HeapProfiler.collectGarbage', {}, 30000)
      await sleep(100)
    }
    const retained = await cdp.evaluate('window.terminalRoots.filter(ref => ref.deref()).length')
    const removed = before - await resizeListeners()
    console.log(JSON.stringify({ cursorBlink, keyboard, tracked, retained, removed }))
    assert.equal(retained, 0, 'Closed xterm elements are still reachable')
    assert.ok(removed >= tracked, 'Closed terminals left their window resize listeners attached')
  } finally {
    await cdp.evaluate('window.terminalAPI.windowClose()').catch(() => {})
    await sleep(1800)
    await app.close()
  }
}

await check(true, true)
for (const cursorBlink of [true, false]) await check(cursorBlink)
