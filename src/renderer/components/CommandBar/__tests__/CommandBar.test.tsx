import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { createRoot } from 'react-dom/client'
import { act } from 'react-dom/test-utils'

const { sessionState, workspaceState, mockWrite, mockMarkAgentRead } = vi.hoisted(() => ({
  sessionState: {
    sessions: [] as Array<Record<string, unknown>>,
    activeSessionId: null as string | null
  },
  workspaceState: {
    workspaces: [] as unknown[],
    activeWorkspaceId: 'w1' as string | null,
    focusedSessionId: 's1' as string | null
  },
  mockWrite: vi.fn(),
  mockMarkAgentRead: vi.fn()
}))

vi.mock('../../../store/sessionStore', () => {
  const useSessionStore = (sel: (s: typeof sessionState) => unknown) => sel(sessionState)
  useSessionStore.getState = () => ({ ...sessionState, markAgentRead: mockMarkAgentRead })
  return { useSessionStore }
})

vi.mock('../../../store/workspaceStore', () => {
  const useWorkspaceStore = (sel: (s: typeof workspaceState) => unknown) => sel(workspaceState)
  return {
    useWorkspaceStore,
    getFocusedSessionId: () => workspaceState.focusedSessionId
  }
})

Object.assign(window, { terminalAPI: { write: mockWrite } })

import { CommandBar } from '../CommandBar'

const roots: Array<ReturnType<typeof createRoot>> = []

beforeEach(() => {
  vi.clearAllMocks()
  localStorage.clear()
  document.body.innerHTML = ''
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
  workspaceState.focusedSessionId = 's1'
  sessionState.sessions = [{
    id: 's1', title: 'prod', shell: 'ssh', cwd: '', pid: 42, color: 'blue',
    ssh: { host: '10.0.0.5', user: 'deploy' }
  }]
})

function render() {
  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = createRoot(container)
  roots.push(root)
  act(() => { root.render(<CommandBar />) })
  return { container, root }
}

afterEach(() => {
  roots.forEach((r) => r.unmount())
  roots.length = 0
})

function inputOf(container: HTMLElement): HTMLInputElement {
  return container.querySelector('input[aria-label="SSH command input"]')!
}

function typeValue(input: HTMLInputElement, value: string) {

  const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')!.set!
  act(() => {
    setter.call(input, value)
    input.dispatchEvent(new Event('input', { bubbles: true }))
  })
}

function keydown(input: HTMLInputElement, key: string) {
  act(() => {
    input.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true }))
  })
}

describe('CommandBar', () => {
  it('isolates drafts and history browsing when switching SSH sessions', () => {
    sessionState.sessions.push({ id: 's2', shell: 'ssh', pid: 42, ssh: { host: 'beta.example' } })
    const { root, container } = render()
    const switchTo = (id: string) => {
      workspaceState.focusedSessionId = id
      act(() => root.render(<CommandBar />))
      return inputOf(container)
    }
    typeValue(inputOf(container), 'echo alpha')
    const beta = switchTo('s2')
    expect(beta.value).toBe('')
    keydown(beta, 'Enter')
    expect(mockWrite).not.toHaveBeenCalled()
    typeValue(beta, 'echo beta')
    keydown(beta, 'Enter')
    expect(mockWrite).toHaveBeenCalledWith('s2', 'echo beta\r')
    const alpha = switchTo('s1')
    expect(alpha.value).toBe('echo alpha')
    keydown(alpha, 'ArrowUp')
    expect(switchTo('s2').value).toBe('')
    keydown(switchTo('s1'), 'ArrowDown')
    expect(inputOf(container).value).toBe('echo alpha')
  })

  it('drops the old draft when a session id is rebound to another destination', () => {
    const { container, root } = render()
    typeValue(inputOf(container), 'echo alpha')
    sessionState.sessions = [{ ...sessionState.sessions[0], ssh: { host: 'beta.example', user: 'deploy' } }]
    act(() => root.render(<CommandBar />))
    const beta = inputOf(container)
    expect(beta.placeholder).toContain('deploy@beta.example')
    keydown(beta, 'Enter')
    expect(mockWrite).not.toHaveBeenCalled()
    expect(beta.value).toBe('')
  })

  it('does not submit a stale command after a focus change or disconnection', () => {
    const { container } = render()
    const input = inputOf(container)
    typeValue(input, 'echo alpha')
    workspaceState.focusedSessionId = 's2'
    keydown(input, 'Enter')
    workspaceState.focusedSessionId = 's1'
    sessionState.sessions[0].pid = 0
    keydown(input, 'Enter')
    expect(mockWrite).not.toHaveBeenCalled()
    expect(input.value).toBe('echo alpha')
  })

  it('does not send or navigate history during IME composition', () => {
    localStorage.setItem('patty-cmd-history', JSON.stringify(['previous']))
    const { container } = render()
    const input = inputOf(container)
    typeValue(input, '中文命令')
    act(() => {
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', isComposing: true, bubbles: true }))
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowUp', isComposing: true, bubbles: true }))
    })
    expect(mockWrite).not.toHaveBeenCalled()
    expect(input.value).toBe('中文命令')
    keydown(input, 'Enter')
    expect(mockWrite).toHaveBeenCalledWith('s1', '中文命令\r')
  })

  it('keeps the draft between compositionstart and compositionend', () => {
    const { container } = render()
    const input = inputOf(container)
    typeValue(input, '正在选词')
    act(() => { input.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true })) })
    keydown(input, 'Enter')
    expect(mockWrite).not.toHaveBeenCalled()
    expect(input.value).toBe('正在选词')
    act(() => { input.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true, data: '正在选词' })) })
    keydown(input, 'Enter')
    expect(mockWrite).toHaveBeenCalledWith('s1', '正在选词\r')
  })

  it('renders the input when the focused session is ssh', () => {
    const { container } = render()
    expect(inputOf(container)).not.toBeNull()
    expect(inputOf(container).placeholder).toContain('deploy@10.0.0.5')
  })

  it('renders nothing for non-ssh sessions', () => {
    sessionState.sessions = [{ id: 's1', title: 'T', shell: 'powershell', cwd: '', pid: 0, color: 'blue' }]
    const { container } = render()
    expect(container.querySelector('input')).toBeNull()
  })

  it('Enter sends the command with CR and clears the input', () => {
    const { container } = render()
    const input = inputOf(container)
    typeValue(input, 'ls -la')
    keydown(input, 'Enter')
    expect(mockWrite).toHaveBeenCalledWith('s1', 'ls -la\r')
    expect(mockMarkAgentRead).toHaveBeenCalledWith('s1')
    expect(input.value).toBe('')
    expect(JSON.parse(localStorage.getItem('patty-cmd-history')!)).toEqual(['ls -la'])
  })

  it('Enter on blank input sends nothing', () => {
    const { container } = render()
    keydown(inputOf(container), 'Enter')
    expect(mockWrite).not.toHaveBeenCalled()
  })

  it('consecutive duplicate commands are not duplicated in history', () => {
    const { container } = render()
    const input = inputOf(container)
    typeValue(input, 'top')
    keydown(input, 'Enter')
    typeValue(input, 'top')
    keydown(input, 'Enter')
    expect(JSON.parse(localStorage.getItem('patty-cmd-history')!)).toEqual(['top'])
    expect(mockWrite).toHaveBeenCalledTimes(2)
  })

  it('ArrowUp recalls the most recent command, ArrowDown restores the draft', () => {
    localStorage.setItem('patty-cmd-history', JSON.stringify(['first', 'second']))
    const { container } = render()
    const input = inputOf(container)
    typeValue(input, 'draft text')
    keydown(input, 'ArrowUp')
    expect(input.value).toBe('second')
    keydown(input, 'ArrowUp')
    expect(input.value).toBe('first')
    keydown(input, 'ArrowDown')
    expect(input.value).toBe('second')
    keydown(input, 'ArrowDown')
    expect(input.value).toBe('draft text')
  })

  it('shows a ghost suffix from history prefix and Tab accepts it', () => {
    localStorage.setItem('patty-cmd-history', JSON.stringify(['echo hello']))
    const { container } = render()
    const input = inputOf(container)
    typeValue(input, 'echo h')
    expect(container.querySelector('[aria-hidden="true"]')?.textContent).toBe('echo hello')
    keydown(input, 'Tab')
    expect(input.value).toBe('echo hello')
  })
})
