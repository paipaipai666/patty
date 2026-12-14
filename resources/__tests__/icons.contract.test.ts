import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'

const root = resolve(__dirname, '../..')
const asset = (path: string) => readFileSync(resolve(root, path))

describe('Patty icons', () => {
  it('ships the same multi-size icon to Windows and the webview', () => {
    const icon = asset('logo/patty-icon.ico')
    expect(asset('resources/icon.ico').equals(icon)).toBe(true)
    expect(asset('src/renderer/public/icon.ico').equals(icon)).toBe(true)
    const sizes = Array.from({ length: icon.readUInt16LE(4) }, (_, i) => {
      const entry = 6 + i * 16
      const size = icon[entry] || 256
      const png = icon.readUInt32LE(entry + 12)
      expect(icon.readUInt32BE(png + 16)).toBe(size)
      expect(icon.readUInt32BE(png + 20)).toBe(size)
      return size
    })
    expect(sizes).toEqual([16, 20, 24, 32, 40, 48, 64, 128, 256])
  })

  it('uses the application icon for both NSIS executables', () => {
    const { bundle } = JSON.parse(asset('src-tauri/tauri.conf.json').toString())
    const icon = '../resources/icon.ico'
    expect(bundle.icon).toContain(icon)
    expect(bundle.windows.nsis).toMatchObject({ installerIcon: icon, uninstallerIcon: icon })
  })

  it('uses the current vector mark on the splash screen', () => {
    expect(asset('src/renderer/public/patty-icon.svg').equals(asset('logo/patty-icon.svg'))).toBe(true)
    expect(asset('src/renderer/index.html').toString()).toContain('src="/patty-icon.svg"')
  })
})
