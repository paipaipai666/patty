import { describe, it, expect, beforeEach, vi } from 'vitest'



const mockKill = vi.fn()
const mockSelectDirectory = vi.fn()

vi.stubGlobal('window', {
  terminalAPI: {
    kill: mockKill,
    selectDirectory: mockSelectDirectory,
    stateLoad: vi.fn(),
    onProgramUpdate: vi.fn(() => ({ ready: Promise.resolve(), unsubscribe: vi.fn() })),
    programStateSnapshot: vi.fn(async () => ({ revision: 0, programs: [] })),
    agentStateSnapshot: vi.fn(async () => ({ revision: 0, agents: [] })),
    onAgentUpdate: vi.fn(() => ({ ready: Promise.resolve(), unsubscribe: vi.fn() }))
  },
  addEventListener: vi.fn()
})

vi.mock('../dirtyScheduler', () => ({ markDirty: vi.fn() }))

import { Terminal } from '@xterm/xterm'
import { registerOsc7Handler } from '../../utils/osc7Handler'
import { useSessionStore } from '../sessionStore'
import { useWorkspaceStore, getFocusedSessionId } from '../workspaceStore'
import {
  createTerminal,
  createSshTerminal,
  createTerminalInCollection,
  createTerminalSplit,
  closeSession,
  closeAllSessions,
  selectSession
} from '../sessionLifecycle'

beforeEach(() => {
  vi.clearAllMocks()
  useSessionStore.setState({
    sessions: [],
    collections: [],
    activeSessionId: null,
    sidebarVisible: true,
    sidebarWidth: 220,
    loaded: true,
    agentStates: {}, agentRevisions: {}, agentRevisionFloor: 0
  })
  useWorkspaceStore.setState({ workspaces: [], activeWorkspaceId: null })
})

describe('createTerminal', () => {
  it('creates the session AND mounts it in a workspace', () => {
    const id = createTerminal({ shell: 'powershell' })
    const sessions = useSessionStore.getState().sessions
    expect(sessions).toHaveLength(1)
    expect(sessions[0].id).toBe(id)
    const ws = useWorkspaceStore.getState().workspaces
    expect(ws).toHaveLength(1)
    expect(ws[0].paneTree.type === 'leaf' && ws[0].paneTree.sessionId).toBe(id)
  })

  it('passes collectionId through to both stores', () => {
    useSessionStore.getState().addCollection('Work', null)
    const collectionId = useSessionStore.getState().collections[0].id
    const id = createTerminal({ collectionId, shell: 'cmd' })
    expect(useSessionStore.getState().sessions[0].collectionId).toBe(collectionId)
    expect(useWorkspaceStore.getState().workspaces[0].collectionId).toBe(collectionId)
    expect(useSessionStore.getState().activeSessionId).toBe(id)
  })
})

describe('createSshTerminal', () => {
  it('snapshots the profile into the session', () => {
    createSshTerminal({ id: 'p1', name: 'prod', host: '10.0.0.5', port: 22, user: 'deploy' })
    const s = useSessionStore.getState().sessions[0]
    expect(s.shell).toBe('ssh')
    expect(s.title).toBe('prod')
    expect(s.ssh).toEqual({ host: '10.0.0.5', port: 22, user: 'deploy', identityFile: undefined })
  })
})

describe('createTerminalInCollection', () => {
  it('creates session + workspace eagerly on picker success', async () => {
    mockSelectDirectory.mockResolvedValue({ canceled: false, directory: 'D:\\work' })
    await createTerminalInCollection('col-1', 'powershell')
    const s = useSessionStore.getState().sessions
    expect(s).toHaveLength(1)
    expect(s[0]).toMatchObject({ cwd: 'D:\\work', collectionId: 'col-1', shell: 'powershell' })
    expect(useWorkspaceStore.getState().workspaces[0].collectionId).toBe('col-1')
  })

  it('is a no-op when the folder picker is canceled', async () => {
    mockSelectDirectory.mockResolvedValue({ canceled: true, directory: null })
    await createTerminalInCollection('col-1', 'powershell')
    expect(useSessionStore.getState().sessions).toHaveLength(0)
    expect(useWorkspaceStore.getState().workspaces).toHaveLength(0)
  })
})

describe('createTerminalSplit', () => {
  it('does not create an orphan session when no pane can be split', () => {
    expect(createTerminalSplit('horizontal')).toBeNull()
    expect(useSessionStore.getState().sessions).toHaveLength(0)
    expect(useWorkspaceStore.getState().workspaces).toHaveLength(0)
  })
  it('keeps the SSH target when creating a neighboring terminal', () => {
    const base = createSshTerminal({ id: 'ssh-profile', name: 'production', host: 'example.test', user: 'deploy', port: 2222 })
    selectSession(base)
    const id = createTerminalSplit('horizontal')
    expect(useSessionStore.getState().sessions.find((session) => session.id === id)).toMatchObject({
      shell: 'ssh',
      ssh: { host: 'example.test', user: 'deploy', port: 2222 }
    })
    expect(getFocusedSessionId()).toBe(id)
    expect(useWorkspaceStore.getState().workspaces).toHaveLength(1)
  })

  it('inherits the literal CMD directory after a split OSC 7 prompt', async () => {
    const base = createTerminal({ shell: 'cmd' })
    const terminal = new Terminal({ allowProposedApi: true })
    const cwd = 'D:\\中文 路径\\demo%20project'
    const write = (chunk: string) => new Promise<void>(done => terminal.write(chunk, done))
    try {
      registerOsc7Handler(terminal, base, useSessionStore.getState().updateCwd)
      await write('\x1b]7;file://MY-PC/' + cwd.slice(0, -9))
      await write(cwd.slice(-9) + '\x1b\\')
      const split = createTerminalSplit('vertical')
      expect(useSessionStore.getState().sessions.find(s => s.id === split)?.cwd).toBe(cwd)
    } finally {
      terminal.dispose()
    }
  })

  it('inherits the focused session cwd and shell, and focuses the new leaf', () => {
    const base = createTerminal({ cwd: 'C:\\proj', shell: 'pwsh' })
    selectSession(base)
    const id = createTerminalSplit('horizontal')
    const s = useSessionStore.getState().sessions
    expect(s).toHaveLength(2)
    expect(s[1]).toMatchObject({ cwd: 'C:\\proj', shell: 'pwsh' })
    expect(getFocusedSessionId()).toBe(id)
    const tree = useWorkspaceStore.getState().workspaces[0].paneTree
    expect(tree.type).toBe('split')
  })
})

describe('closeSession / closeAllSessions', () => {
  it('kills the PTY once and prunes the session from every workspace', () => {
    const id = createTerminal({ shell: 'powershell' })
    closeSession(id)
    expect(mockKill.mock.calls.filter((c) => c[0] === id)).toHaveLength(1)
    expect(useSessionStore.getState().sessions).toHaveLength(0)
    expect(useWorkspaceStore.getState().workspaces).toHaveLength(0)
  })

  it('closeAllSessions empties both stores', () => {
    createTerminal({ shell: 'cmd' })
    createTerminal({ shell: 'pwsh' })
    closeAllSessions()
    expect(useSessionStore.getState().sessions).toHaveLength(0)
    expect(useWorkspaceStore.getState().workspaces).toHaveLength(0)
  })
})

describe('selectSession', () => {
  it('activates the session and makes its workspace visible', () => {
    const a = createTerminal({ shell: 'cmd' })
    const b = createTerminal({ shell: 'pwsh' })
    selectSession(a)
    expect(useSessionStore.getState().activeSessionId).toBe(a)
    const ws = useWorkspaceStore.getState()
    const activeWs = ws.workspaces.find((w) => w.id === ws.activeWorkspaceId)
    expect(activeWs && JSON.stringify(activeWs.paneTree).includes(a)).toBe(true)
    expect(b).not.toBe(a)
  })
})
