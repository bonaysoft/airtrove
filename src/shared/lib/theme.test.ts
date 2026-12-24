import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  applyTheme,
  getThemePreference,
  resolveTheme,
  setThemePreference,
  THEME_STORAGE_KEY,
  watchTheme,
} from '@/shared/lib/theme'

function deviceScheme(light: boolean) {
  const listeners = new Set<() => void>()
  const query = {
    get matches() {
      return light
    },
    addEventListener: (_: string, listener: () => void) => listeners.add(listener),
    removeEventListener: (_: string, listener: () => void) => listeners.delete(listener),
  }
  vi.spyOn(window, 'matchMedia').mockReturnValue(query as unknown as MediaQueryList)
  return {
    change(next: boolean) {
      light = next
      for (const listener of listeners) listener()
    },
  }
}

afterEach(() => {
  vi.restoreAllMocks()
  window.localStorage.clear()
  delete document.documentElement.dataset.theme
})

describe('appearance', () => {
  it('follows the device by default, and stays dark when the device states no preference', () => {
    deviceScheme(true)
    expect(getThemePreference()).toBe('system')
    expect(resolveTheme('system')).toBe('light')
    deviceScheme(false)
    expect(resolveTheme('system')).toBe('dark')
  })

  it('remembers a chosen theme and applies it to the page', () => {
    deviceScheme(false)
    setThemePreference('light')
    expect(window.localStorage.getItem(THEME_STORAGE_KEY)).toBe('light')
    expect(document.documentElement.dataset.theme).toBe('light')

    setThemePreference('system')
    expect(window.localStorage.getItem(THEME_STORAGE_KEY)).toBeNull()
    expect(document.documentElement.dataset.theme).toBe('dark')
  })

  it('switches with the device while following it, and not once a theme is chosen', () => {
    const device = deviceScheme(false)
    const stop = watchTheme()
    applyTheme()
    expect(document.documentElement.dataset.theme).toBe('dark')

    device.change(true)
    expect(document.documentElement.dataset.theme).toBe('light')

    setThemePreference('dark')
    device.change(false)
    device.change(true)
    expect(document.documentElement.dataset.theme).toBe('dark')
    stop()
  })

  it('takes a choice made in another tab', () => {
    deviceScheme(false)
    const stop = watchTheme()
    window.localStorage.setItem(THEME_STORAGE_KEY, 'light')
    window.dispatchEvent(new StorageEvent('storage', { key: THEME_STORAGE_KEY }))
    expect(document.documentElement.dataset.theme).toBe('light')
    stop()
  })

  it('keeps the choice for the page when storage is blocked', () => {
    deviceScheme(false)
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new Error('blocked')
    })
    setThemePreference('light')
    expect(getThemePreference()).toBe('light')
    expect(document.documentElement.dataset.theme).toBe('light')
    vi.mocked(Storage.prototype.setItem).mockRestore()
    setThemePreference('system')
    expect(getThemePreference()).toBe('system')
  })
})
