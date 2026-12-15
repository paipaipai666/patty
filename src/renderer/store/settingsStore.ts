import { create } from 'zustand'
import type { AppSettings } from '../../shared/settingsTypes'
import { DEFAULT_SETTINGS } from '../../shared/defaultSettings'
import { applyTheme, applyFontSettings, getThemeColors } from '../styles/themes'


function cacheBootTheme(theme: string, customThemes: AppSettings['customThemes']) {
  try {
    const colors = getThemeColors(theme, customThemes)
    localStorage.setItem('patty-theme', theme)
    localStorage.setItem('patty-boot-bg', colors.ui['--bg-app'])

    localStorage.setItem('patty-boot-ui', JSON.stringify(colors.ui))
    document.documentElement.dataset.theme = theme
  } catch {

  }
}

type SettingValue = AppSettings[keyof AppSettings]
const writes = new Map<keyof AppSettings, Promise<{ saved: boolean; value: SettingValue }>>()

function applySetting(key: keyof AppSettings, settings: AppSettings) {
  if (key === 'theme' || key === 'customThemes') {
    applyTheme(settings.theme, settings.customThemes)
    cacheBootTheme(settings.theme, settings.customThemes)
  }
  if (key === 'fontFamily' || key === 'fontSize') {
    applyFontSettings(settings.fontFamily, settings.fontSize)
  }
}

export interface SettingsStore {
  settings: AppSettings
  loaded: boolean
  settingsOpen: boolean
                                                                             
  settingsCategory: string | null

  init: () => Promise<void>
  updateSetting: <K extends keyof AppSettings>(key: K, value: AppSettings[K]) => Promise<boolean>
  openSettings: (category?: string) => void
  closeSettings: () => void
}

export const useSettingsStore = create<SettingsStore>((set, get) => ({
  settings: DEFAULT_SETTINGS,
  loaded: false,
  settingsOpen: false,
  settingsCategory: null,

  init: async () => {
    try {
      const settings = await window.terminalAPI.settingsGetAll()
      set({ settings, loaded: true })
      cacheBootTheme(settings.theme, settings.customThemes)
      applyTheme(settings.theme, settings.customThemes)
      applyFontSettings(settings.fontFamily, settings.fontSize)
    } catch (err) {
      console.error('Failed to load settings:', err)
      set({ loaded: true })
    }
  },

  updateSetting: async (key, value) => {
    const prev = get().settings
    const next = { ...prev, [key]: value }
    const write = async (lastSaved: SettingValue) => {
      try {
        await window.terminalAPI.settingsSet(key, value)
        return { saved: true, value }
      } catch (err) {
        console.error('Failed to save setting:', err)
        return { saved: false, value: lastSaved }
      }
    }
    const previous = writes.get(key)
    const pending = previous ? previous.then(result => write(result.value)) : write(prev[key])
    writes.set(key, pending)
    set({ settings: next })
    applySetting(key, next)

    const result = await pending
    if (writes.get(key) === pending) {
      writes.delete(key)
      if (!result.saved) {
        const restored = { ...get().settings, [key]: result.value }
        set({ settings: restored })
        applySetting(key, restored)
      }
    }
    return result.saved
  },

  openSettings: (category) => set({ settingsOpen: true, settingsCategory: category ?? null }),
  closeSettings: () => set({ settingsOpen: false, settingsCategory: null })
}))
