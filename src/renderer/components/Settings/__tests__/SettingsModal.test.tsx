import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { createRoot } from 'react-dom/client'
import { act } from 'react-dom/test-utils'
import type { SshProfile } from '../../../../shared/settingsTypes'
import { toast } from '../../../store/toastStore'

const { mockUpdateSetting, mockCloseSettings, settingsState } = vi.hoisted(() => {
  const mockUpdateSetting = vi.fn().mockResolvedValue(true)
  const mockCloseSettings = vi.fn()
  const settingsState = {
    settings: {
      theme: 'dark',
      fontFamily: 'Cascadia Code',
      fontSize: 14,
      cursorStyle: 'bar',
      cursorBlink: true,
      opacity: 1.0,
      scrollback: 5000,
      defaultShell: 'powershell',
      sidebarPosition: 'left',
      shortcuts: {
        commandPalette: 'Ctrl+Shift+P',
        newTerminal: 'Ctrl+T',
        closeTerminal: 'Ctrl+W',
        nextTab: 'Ctrl+]',
        prevTab: 'Ctrl+[',
        toggleSidebar: 'Ctrl+B',
        settings: 'Ctrl+,',
        splitHorizontal: 'Ctrl+Shift+D',
        splitVertical: 'Ctrl+Shift+E',
        closePane: 'Ctrl+Shift+W',
        turnDirectory: 'Ctrl+Shift+J',
        previousTurn: 'Ctrl+Shift+PageUp',
        nextTurn: 'Ctrl+Shift+PageDown',
        returnToLive: 'Ctrl+Shift+End'
      },

      customThemes: [] as Array<{ id: string; name: string; ui: Record<string, string>; terminal: Record<string, string> }>,
      notifications: { claudeCode: true, openCode: true, codex: true, ohMyPi: true, qwenCode: true, copilotCli: true },
      sshProfiles: [] as SshProfile[]
    },
    settingsOpen: true,
    settingsCategory: null,
    closeSettings: mockCloseSettings,
    updateSetting: mockUpdateSetting,
    init: vi.fn().mockResolvedValue(undefined),
    openSettings: vi.fn(),
    loaded: true
  }
  return { mockUpdateSetting, mockCloseSettings, settingsState }
})

vi.mock('../../../store/settingsStore', () => {
  const useSettingsStore = (sel: (s: typeof settingsState) => unknown) => sel(settingsState)
  useSettingsStore.getState = () => settingsState
  return { useSettingsStore }
})

vi.mock('../../../hooks/useAnimatedMount', () => ({
  useAnimatedMount: (open: boolean) => ({ mounted: open, exiting: false })
}))

vi.mock('../../../store/toastStore', () => ({
  toast: vi.fn()
}))

import { SettingsModal } from '../SettingsModal'
import { formatShortcut } from '../../../commands/shortcuts'

describe('formatShortcut', () => {
  it('Ctrl+letter', () => {
    expect(formatShortcut(new KeyboardEvent('keydown', { key: 't', ctrlKey: true }))).toBe('Ctrl+T')
  })

  it('Ctrl+Shift+letter', () => {
    expect(formatShortcut(new KeyboardEvent('keydown', { key: 'd', ctrlKey: true, shiftKey: true }))).toBe('Ctrl+Shift+D')
  })

  it('Ctrl+Alt+key', () => {
    expect(formatShortcut(new KeyboardEvent('keydown', { key: ',', ctrlKey: true, altKey: true }))).toBe('Ctrl+Alt+,')
  })

  it('Meta+key uses Meta prefix', () => {
    expect(formatShortcut(new KeyboardEvent('keydown', { key: 'b', metaKey: true }))).toBe('Meta+B')
  })

  it('modifier-only key returns just the modifier', () => {
    expect(formatShortcut(new KeyboardEvent('keydown', { key: 'Control', ctrlKey: true }))).toBe('Ctrl')
  })

  it('keeps special key names as-is', () => {
    expect(formatShortcut(new KeyboardEvent('keydown', { key: 'Escape' }))).toBe('Escape')
  })

  it('Enter key', () => {
    expect(formatShortcut(new KeyboardEvent('keydown', { key: 'Enter' }))).toBe('Enter')
  })

  it('Shift+F1', () => {
    expect(formatShortcut(new KeyboardEvent('keydown', { key: 'F1', shiftKey: true }))).toBe('Shift+F1')
  })

  it('single letter uppercases', () => {
    expect(formatShortcut(new KeyboardEvent('keydown', { key: 'a' }))).toBe('A')
  })
})

const roots: ReturnType<typeof createRoot>[] = []

beforeEach(() => {
  vi.clearAllMocks()
  settingsState.settings.customThemes = []
  settingsState.settings.sshProfiles = []
  settingsState.settings.theme = 'dark'
  settingsState.settingsOpen = true
  document.body.innerHTML = ''
  ;(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true
})

afterEach(() => {
  roots.forEach(r => r.unmount())
  roots.length = 0
})

function render() {
  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = createRoot(container)
  roots.push(root)
  act(() => { root.render(<SettingsModal />) })
  return { container, root }
}

describe('SettingsModal', () => {
  it('returns null when settingsOpen=false', () => {
    settingsState.settingsOpen = false
    const { container } = render()
    expect(container.innerHTML).toBe('')
  })

  it('renders modal with all 6 category nav items when open', () => {
    const { container } = render()
    expect(container.textContent).toContain('Appearance')
    expect(container.textContent).toContain('Terminal')
    expect(container.textContent).toContain('Shortcuts')
    expect(container.textContent).toContain('Layout')
    expect(container.textContent).toContain('Notifications')
    expect(container.textContent).toContain('SSH')
  })

  it('category navigation switches sections', () => {
    const { container } = render()
    const navButtons = container.querySelectorAll('nav button')
    expect(navButtons.length).toBe(6)
    act(() => { (navButtons[1] as HTMLButtonElement).click() })
    expect(container.textContent).toContain('Cursor')
    act(() => { (navButtons[2] as HTMLButtonElement).click() })
    expect(container.textContent).toContain('Keyboard Shortcuts')
    act(() => { (navButtons[3] as HTMLButtonElement).click() })
    expect(container.textContent).toContain('Sidebar')
    act(() => { (navButtons[4] as HTMLButtonElement).click() })
    expect(container.textContent).toContain('Attention Notifications')
    act(() => { (navButtons[5] as HTMLButtonElement).click() })
    expect(container.textContent).toContain('SSH Profiles')
  })

  it('shows when the selected shell would fall back without rewriting the preference', async () => {
    const previous = window.terminalAPI
    settingsState.settings.defaultShell = 'pwsh'
    try {
      Object.assign(window, { terminalAPI: { shellAvailability: vi.fn(async () => ({ pwsh: 'powershell' })) } })
      const { container } = render()
      await act(async () => container.querySelectorAll<HTMLButtonElement>('nav button')[1].click())
      expect(container.querySelector<HTMLInputElement>('[aria-label="Default shell"]')?.value).toContain('PowerShell 7 (unavailable)')
      expect(container.textContent).toContain('Windows PowerShell')
      expect(mockUpdateSetting).not.toHaveBeenCalled()
    } finally {
      settingsState.settings.defaultShell = 'powershell'
      window.terminalAPI = previous
    }
  })

  it('imports each new SSH alias once and reports unsupported directives', async () => {
    const existing = { id: 'first', name: 'alpha', host: 'server.example', user: 'ops' }
    settingsState.settings.sshProfiles = [existing]
    const alias = { name: 'beta', host: existing.host, user: existing.user, port: 2222 }
    const sshConfigImport = vi.fn(async () => ({ success: true, profiles: [existing, alias, alias], skipped: ['Match', 'Include'] }))
    const previous = window.terminalAPI
    try {
      Object.assign(window, { terminalAPI: { sshConfigImport } })
      const { container } = render()
      act(() => container.querySelectorAll<HTMLButtonElement>('nav button')[5].click())
      const button = Array.from(container.querySelectorAll('button')).find(item => item.textContent === 'Import from ~/.ssh/config')!
      await act(async () => button.click())
      expect(mockUpdateSetting).toHaveBeenCalledWith('sshProfiles', [existing, { ...alias, id: expect.any(String) }])
      expect(toast).toHaveBeenCalledWith('Imported 1 profile(s)', 'info')
      expect(vi.mocked(toast).mock.calls.flat().join(' ')).toContain('Match, Include')
    } finally {
      window.terminalAPI = previous
    }
  })

  it('reports an SSH import save failure and allows a retry', async () => {
    const profiles = [{ name: 'test', host: 'test.example' }]
    const sshConfigImport = vi.fn(async () => ({ success: true, profiles }))
    const previous = window.terminalAPI
    try {
      Object.assign(window, { terminalAPI: { sshConfigImport } })
      mockUpdateSetting.mockResolvedValueOnce(false)
      const { container } = render()
      act(() => container.querySelectorAll<HTMLButtonElement>('nav button')[5].click())
      const button = Array.from(container.querySelectorAll('button')).find(item => item.textContent === 'Import from ~/.ssh/config')!
      await act(async () => button.click())
      expect(toast).toHaveBeenCalledTimes(1)
      expect(toast).toHaveBeenCalledWith('SSH config import failed: Could not save SSH profiles')
      expect(button.disabled).toBe(false)
      await act(async () => button.click())
      expect(toast).toHaveBeenLastCalledWith('Imported 1 profile(s)', 'info')
    } finally {
      window.terminalAPI = previous
    }
  })

  it('shortcut capture mode works', () => {
    const { container } = render()
    const navButtons = container.querySelectorAll('nav button')
    act(() => { (navButtons[2] as HTMLButtonElement).click() })
    const editBtn = Array.from(container.querySelectorAll('button')).find(b => b.textContent === 'Edit')
    expect(editBtn).toBeTruthy()
    act(() => { editBtn!.click() })
    expect(container.textContent).toContain('Press keys...')
    const cancelBtn = Array.from(container.querySelectorAll('button')).find(b => b.textContent === 'Cancel')
    expect(cancelBtn).toBeTruthy()
  })

  it('toggle switch click updates setting', () => {
    const { container } = render()
    const navButtons = container.querySelectorAll('nav button')
    act(() => { (navButtons[4] as HTMLButtonElement).click() })
    const toggle = container.querySelector('[role="switch"]') as HTMLButtonElement
    expect(toggle).toBeTruthy()
    act(() => { toggle.click() })
    expect(mockUpdateSetting).toHaveBeenCalled()
  })

  it('close button calls closeSettings', () => {
    const { container } = render()
    const headerTitle = container.querySelector('#settings-title')
    const closeBtn = headerTitle?.parentElement?.querySelector('button')
    expect(closeBtn).toBeTruthy()
    act(() => { closeBtn!.click() })
    expect(mockCloseSettings).toHaveBeenCalledTimes(1)
  })

  it('Escape while not capturing closes settings', () => {
    render()
    act(() => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))
    })
    expect(mockCloseSettings).toHaveBeenCalledTimes(1)
  })

  it('Escape during shortcut capture cancels capture without closing', () => {
    const { container } = render()
    const navButtons = container.querySelectorAll('nav button')
    act(() => { (navButtons[2] as HTMLButtonElement).click() })
    const editBtns = Array.from(container.querySelectorAll('button'))
    const editBtn = editBtns.find(b => b.textContent === 'Edit')
    act(() => { editBtn!.click() })
    expect(container.textContent).toContain('Press keys...')
    act(() => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))
    })
    expect(container.textContent).not.toContain('Press keys...')
    expect(mockCloseSettings).toHaveBeenCalledTimes(0)
  })

  it('shortcut capture completes on key combo', () => {
    const { container } = render()
    const navButtons = container.querySelectorAll('nav button')
    act(() => { (navButtons[2] as HTMLButtonElement).click() })
    const editBtn = Array.from(container.querySelectorAll('button')).find(b => b.textContent === 'Edit')
    act(() => { editBtn!.click() })
    act(() => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'y', ctrlKey: true, bubbles: true }))
    })
    expect(mockUpdateSetting).toHaveBeenCalledWith('shortcuts', expect.objectContaining({ newTerminal: 'Ctrl+Y' }))
  })

  it('lists every application shortcut, including split and pane operations', () => {
    const { container } = render()
    act(() => container.querySelectorAll<HTMLButtonElement>('nav button')[2].click())
    expect(container.querySelectorAll('button').length).toBeGreaterThan(9)
    expect(container.textContent).toContain('Split horizontally')
    expect(container.textContent).toContain('Split vertically')
    expect(container.textContent).toContain('Close pane')
    expect(container.textContent).toContain('Ctrl+Shift+D')
  })

  it('rejects conflicting keys and leaves capture active until a valid choice', () => {
    const { container } = render()
    act(() => container.querySelectorAll<HTMLButtonElement>('nav button')[2].click())
    const edit = Array.from(container.querySelectorAll('button')).find(button => button.textContent === 'Edit')
    act(() => edit?.click())
    act(() => window.dispatchEvent(new KeyboardEvent('keydown', { key: 'w', ctrlKey: true, bubbles: true })))
    expect(mockUpdateSetting).not.toHaveBeenCalled()
    expect(container.querySelector('[role="alert"]')?.textContent).toBe('Already used by close terminal. Choose another shortcut.')
    expect(container.textContent).toContain('Press keys...')
    act(() => window.dispatchEvent(new KeyboardEvent('keydown', { key: 'y', ctrlKey: true, bubbles: true })))
    expect(mockUpdateSetting).toHaveBeenCalledWith('shortcuts', expect.objectContaining({ newTerminal: 'Ctrl+Y' }))
    expect(container.querySelector('[role="alert"]')).toBeNull()
  })

  it.each([
    { key: 'x', message: 'Use Ctrl, Alt, Meta or a function key. Escape cancels.' },
    { key: 'c', ctrlKey: true, message: 'Reserved for terminal copy, paste, interrupt or session navigation.' },
    { key: '1', ctrlKey: true, message: 'Reserved for terminal copy, paste, interrupt or session navigation.' }
  ])('does not capture reserved or plain-text input: $key', ({ message, ...event }) => {
    const { container } = render()
    act(() => container.querySelectorAll<HTMLButtonElement>('nav button')[2].click())
    const edit = Array.from(container.querySelectorAll('button')).find(button => button.textContent === 'Edit')
    act(() => edit?.click())
    act(() => window.dispatchEvent(new KeyboardEvent('keydown', { ...event, bubbles: true })))
    expect(mockUpdateSetting).not.toHaveBeenCalled()
    expect(container.querySelector('[role="alert"]')?.textContent).toBe(message)
  })

  it('ignores input-method confirmation and modifier-only keys, and supports the Cancel button', () => {
    const { container } = render()
    act(() => container.querySelectorAll<HTMLButtonElement>('nav button')[2].click())
    const edit = Array.from(container.querySelectorAll('button')).find(button => button.textContent === 'Edit')
    act(() => edit?.click())
    act(() => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Control', ctrlKey: true, shiftKey: true, bubbles: true }))
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', isComposing: true, bubbles: true }))
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', isComposing: true, bubbles: true }))
    })
    expect(mockUpdateSetting).not.toHaveBeenCalled()
    expect(mockCloseSettings).not.toHaveBeenCalled()
    expect(container.textContent).toContain('Press keys...')
    act(() => edit?.click())
    expect(container.textContent).not.toContain('Press keys...')
    act(() => window.dispatchEvent(new KeyboardEvent('keydown', { key: 'y', ctrlKey: true, bubbles: true })))
    expect(mockUpdateSetting).not.toHaveBeenCalled()
  })

  it('terminal section cursor style buttons work', () => {
    const { container } = render()
    const navButtons = container.querySelectorAll('nav button')
    act(() => { (navButtons[1] as HTMLButtonElement).click() })
    const cursorBtns = Array.from(container.querySelectorAll('button')).filter(b =>
      ['Block', 'Underline', 'Bar'].includes(b.textContent!)
    )
    expect(cursorBtns.length).toBe(3)
    act(() => { cursorBtns[0].click() })
    expect(mockUpdateSetting).toHaveBeenCalledWith('cursorStyle', 'block')
  })

  it('layout section sidebar position buttons work', () => {
    const { container } = render()
    const navButtons = container.querySelectorAll('nav button')
    act(() => { (navButtons[3] as HTMLButtonElement).click() })
    const posBtns = Array.from(container.querySelectorAll('button')).filter(b =>
      ['Left', 'Right'].includes(b.textContent!)
    )
    expect(posBtns.length).toBe(2)
    act(() => { posBtns[1].click() })
    expect(mockUpdateSetting).toHaveBeenCalledWith('sidebarPosition', 'right')
  })

  it('ThemeEditor appears with custom themes', () => {
    settingsState.settings.customThemes = [{ id: 't1', name: 'My Theme', ui: { '--bg-app': '#000' }, terminal: { '--black': '#000' } }]
    settingsState.settings.theme = 't1'
    const { container } = render()
    expect(container.textContent).toContain('My Theme')
    const themeItem = container.querySelector('[class*="themeItem"]') as HTMLElement
    expect(themeItem).toBeTruthy()
    act(() => { themeItem.click() })
    expect(container.textContent).toContain('App Background')
  })

  it('ThemeEditor delete removes theme and reverts to builtin', () => {
    settingsState.settings.customThemes = [{ id: 't1', name: 'My Theme', ui: { '--bg-app': '#000' }, terminal: { '--black': '#000' } }]
    settingsState.settings.theme = 't1'
    const { container } = render()
    const deleteBtns = Array.from(container.querySelectorAll('button')).filter(b => b.getAttribute('aria-label') === 'Delete theme')
    expect(deleteBtns.length).toBe(1)
    act(() => { deleteBtns[0].click() })
    expect(mockUpdateSetting).toHaveBeenCalledWith('customThemes', [])
    expect(mockUpdateSetting).toHaveBeenCalledWith('theme', 'dark')
  })
})
