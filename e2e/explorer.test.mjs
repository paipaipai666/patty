import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { launchApp, resolveExe } from './harness.mjs'
import { sleep } from './cdp.mjs'

const initial = resolve('.')
const app = await launchApp({
  args: ['--open-dir', `${initial}/.`],
  state: {
    sessions: [{ id: 'saved', title: 'Saved', cwd: '', shell: 'cmd', color: 'blue', createdAt: 1, collectionId: null }],
    activeSessionId: 'saved', collections: [], sidebarVisible: true, sidebarWidth: 240,
    workspaces: [{ id: 'original', name: 'Original', collectionId: null, focusedPaneId: 'pane', paneTree: { id: 'pane', type: 'leaf', sessionId: 'saved' } }],
    activeWorkspaceId: 'original'
  },
  settings: {
    defaultShell: 'cmd',
    notifications: { claudeCode: false, openCode: false, codex: false, ohMyPi: false, qwenCode: false, copilotCli: false }
  }
})

const { cdp, appData } = app
const folder = join(appData, '中文 & spaces (100%)')
const open = directory => execFileSync(resolveExe(), ['--open-dir', `${directory}/.`], {
  env: { ...process.env, APPDATA: appData, PATTY_E2E_INTEGRATION_HOME: join(appData, 'integrations'), WEBVIEW2_USER_DATA_FOLDER: join(appData, 'webview') },
  timeout: 15000
})

async function checkSessions(paths) {
  await cdp.waitFor(`(await window.terminalAPI.stateLoad()).sessions.length === ${paths.length + 1}`)
  const state = await cdp.evaluate('window.terminalAPI.stateLoad()')
  assert.equal(state.sessions[0].id, 'saved')
  assert.equal(state.workspaces.length, paths.length + 1)
  assert.deepEqual(state.sessions.slice(1).map(s => [s.cwd, s.shell]), paths.map(path => [path, 'cmd']))
  assert.equal(state.activeSessionId, state.sessions.at(-1).id)
  assert.equal(state.workspaces.find(w => w.id === state.activeWorkspaceId).paneTree.sessionId, state.activeSessionId)
  await cdp.waitFor(`document.activeElement?.matches('.xterm-helper-textarea')`)
}

try {
  await checkSessions([initial])
  mkdirSync(folder)
  writeFileSync(join(folder, 'patty-probe.txt'), 'explorer-working-directory-ok')
  await cdp.evaluate('window.terminalAPI.windowMinimize()')
  open(folder)
  open(folder)
  await checkSessions([initial, folder, folder])
  await cdp.insertText('type patty-probe.txt > "%APPDATA%\\patty-result.txt"')
  await cdp.pressEnter()
  const result = join(appData, 'patty-result.txt')
  for (let i = 0; i < 50 && !existsSync(result); i++) await sleep(100)
  assert.equal(readFileSync(result, 'utf8').trim(), 'explorer-working-directory-ok')
  open(join(folder, 'missing'))
  await cdp.waitFor(`document.body.innerText.includes('The selected folder is no longer available.')`)
  await checkSessions([initial, folder, folder])
  console.log('PASS: Explorer launches, workspace restoration, focus, working directory and invalid paths')
} finally {
  await app.close()
}
