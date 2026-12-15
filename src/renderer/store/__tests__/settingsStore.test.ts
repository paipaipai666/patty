import { describe, it, expect, beforeEach, vi } from 'vitest'
import type { AppSettings } from '../../../shared/settingsTypes'

const mockSettingsGetAll = vi.fn()
const mockSettingsSet = vi.fn()

vi.stubGlobal('window', {
  terminalAPI: {
    settingsGetAll: mockSettingsGetAll,
    settingsSet: mockSettingsSet
  },
  addEventListener: vi.fn()
})

vi.stubGlobal('localStorage', {
  setItem: vi.fn()
})

const styleMap = new Map<string, string>()
const mockSetProperty = vi.fn((key: string, value: string) => { styleMap.set(key, value) })
const mockRemoveProperty = vi.fn((key: string) => { styleMap.delete(key) })

vi.stubGlobal('document', {
  documentElement: {
    style: {
      setProperty: mockSetProperty,
      removeProperty: mockRemoveProperty
    },
    dataset: {}
  }
})

const DEFAULT_SETTINGS: AppSettings = {
  desktopNotifications: true,
  theme: 'dark',
  windowMaterial: 'auto',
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
  customThemes: [],
  notifications: {
    claudeCode: true,
    openCode: true,
    codex: true,
    ohMyPi: true,
    qwenCode: true,
    copilotCli: true
  },
  sshProfiles: []
}

import { useSettingsStore } from '../settingsStore'

beforeEach(() => {
  vi.clearAllMocks()
  styleMap.clear()
  useSettingsStore.setState({
    settings: DEFAULT_SETTINGS,
    loaded: false,
    settingsOpen: false
  })
})

describe('init', () => {
  it('loads settings from terminalAPI and applies theme', async () => {
    mockSettingsGetAll.mockResolvedValue(DEFAULT_SETTINGS)
    await useSettingsStore.getState().init()
    const state = useSettingsStore.getState()
    expect(state.loaded).toBe(true)
    expect(state.settings.theme).toBe('dark')
    expect(localStorage.setItem).toHaveBeenCalledWith('patty-theme', 'dark')

    expect(localStorage.setItem).toHaveBeenCalledWith('patty-boot-bg', '#202020')
    expect(mockSetProperty).toHaveBeenCalled()
  })

  it('handles load failure gracefully', async () => {
    mockSettingsGetAll.mockRejectedValue(new Error('fail'))
    await useSettingsStore.getState().init()
    expect(useSettingsStore.getState().loaded).toBe(true)
  })
})

function holdNextSave() {
  let rejectSave!: (reason: Error) => void
  mockSettingsSet.mockReturnValueOnce(new Promise<void>((_, reject) => { rejectSave = reject }))
  return rejectSave
}

describe('updateSetting', () => {
  it('updates a setting optimistically', async () => {
    mockSettingsSet.mockResolvedValue(undefined)
    await useSettingsStore.getState().updateSetting('fontSize', 18)
    expect(useSettingsStore.getState().settings.fontSize).toBe(18)
    expect(mockSettingsSet).toHaveBeenCalledWith('fontSize', 18)
  })

  it('applies theme when theme setting changes', async () => {
    mockSettingsSet.mockResolvedValue(undefined)
    await useSettingsStore.getState().updateSetting('theme', 'light')
    expect(mockSetProperty).toHaveBeenCalled()

    expect(localStorage.setItem).toHaveBeenCalledWith('patty-theme', 'light')
    expect(localStorage.setItem).toHaveBeenCalledWith('patty-boot-bg', '#f3f3f3')
  })

  it('applies theme when customThemes changes', async () => {
    mockSettingsSet.mockResolvedValue(undefined)
    await useSettingsStore.getState().updateSetting('customThemes', [])
    expect(mockSetProperty).toHaveBeenCalled()
  })

  it('applies font when fontFamily changes', async () => {
    mockSettingsSet.mockResolvedValue(undefined)
    await useSettingsStore.getState().updateSetting('fontFamily', 'Fira Code')
    expect(mockSetProperty).toHaveBeenCalledWith(
      '--font-mono',
      "'Fira Code', Consolas, 'Courier New', monospace"
    )
  })

  it('reports failed profile writes without reverting an unrelated preference', async () => {
    const failFirst = holdNextSave()
    mockSettingsSet.mockResolvedValueOnce(undefined)
    const { updateSetting } = useSettingsStore.getState()
    const pending = updateSetting('sshProfiles', [{ id: 'a', name: 'a', host: 'a.example' }])
    const other = await updateSetting('defaultShell', 'pwsh')
    failFirst(new Error('cannot save SSH profiles'))
    const saved = await pending
    expect(useSettingsStore.getState().settings.defaultShell).toBe('pwsh')
    expect(useSettingsStore.getState().settings.sshProfiles).toEqual([])
    expect(saved).toBe(false)
    expect(other).toBe(true)
  })

  it('restores the last saved profiles after overlapping writes both fail', async () => {
    const failFirst = holdNextSave()
    mockSettingsSet.mockRejectedValueOnce(new Error('second failure'))
    const { updateSetting } = useSettingsStore.getState()
    const a = updateSetting('sshProfiles', [{ id: 'a', name: 'a', host: 'a.example' }])
    const b = updateSetting('sshProfiles', [{ id: 'b', name: 'b', host: 'b.example' }])
    expect(useSettingsStore.getState().settings.sshProfiles[0].id).toBe('b')
    expect(mockSettingsSet).toHaveBeenCalledTimes(1)
    failFirst(new Error('first failure'))
    expect(await Promise.all([a, b])).toEqual([false, false])
    expect(useSettingsStore.getState().settings.sshProfiles).toEqual([])
  })

  it('keeps the first successful profile write when a later edit fails', async () => {
    mockSettingsSet.mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error('failed edit'))
    const { updateSetting } = useSettingsStore.getState()
    const profiles = [{ id: 'a', name: 'a', host: 'a.example' }]
    const first = updateSetting('sshProfiles', profiles)
    const second = updateSetting('sshProfiles', [])
    expect(await Promise.all([first, second])).toEqual([true, false])
    expect(useSettingsStore.getState().settings.sshProfiles).toEqual(profiles)
  })

  it('rolls back on IPC failure', async () => {
    mockSettingsSet.mockRejectedValue(new Error('save failed'))
    await useSettingsStore.getState().updateSetting('fontSize', 100)

    expect(useSettingsStore.getState().settings.fontSize).toBe(14)
  })

  it('rolls back theme side effects (DOM + boot cache) on IPC failure', async () => {

    mockSettingsSet.mockRejectedValue(new Error('save failed'))
    await useSettingsStore.getState().updateSetting('theme', 'light')

    expect(useSettingsStore.getState().settings.theme).toBe('dark')

    const themeWrites = vi
      .mocked(localStorage.setItem)
      .mock.calls.filter((c) => c[0] === 'patty-theme')

    expect(themeWrites.at(-1)?.[1]).toBe('dark')

    const bgWrites = mockSetProperty.mock.calls.filter((c) => c[0] === '--bg-app')
    expect(bgWrites.at(-1)?.[1]).toBe('#202020')
  })
})

describe('openSettings / closeSettings', () => {
  it('toggles settingsOpen', () => {
    useSettingsStore.getState().openSettings()
    expect(useSettingsStore.getState().settingsOpen).toBe(true)
    useSettingsStore.getState().closeSettings()
    expect(useSettingsStore.getState().settingsOpen).toBe(false)
  })
})
