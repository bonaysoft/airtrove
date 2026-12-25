import { useSyncExternalStore } from 'react'

export type ThemePreference = 'system' | 'light' | 'dark'
export type Theme = 'light' | 'dark'

export const THEME_STORAGE_KEY = 'theme'

const LIGHT_QUERY = '(prefers-color-scheme: light)'
const listeners = new Set<() => void>()
let memoryPreference: ThemePreference | null = null

export function getThemePreference(): ThemePreference {
  if (memoryPreference) return memoryPreference
  try {
    const stored = window.localStorage.getItem(THEME_STORAGE_KEY)
    if (stored === 'light' || stored === 'dark') return stored
  } catch {}
  return 'system'
}

export function resolveTheme(preference: ThemePreference): Theme {
  if (preference !== 'system') return preference
  return window.matchMedia?.(LIGHT_QUERY).matches ? 'light' : 'dark'
}

export function applyTheme(theme: Theme = resolveTheme(getThemePreference())) {
  document.documentElement.dataset.theme = theme
  for (const listener of listeners) listener()
}

export function setThemePreference(preference: ThemePreference) {
  memoryPreference = null
  try {
    if (preference === 'system') window.localStorage.removeItem(THEME_STORAGE_KEY)
    else window.localStorage.setItem(THEME_STORAGE_KEY, preference)
  } catch {
    memoryPreference = preference
  }
  applyTheme(resolveTheme(preference))
  reloadToRecolourIosStatusBar()
}

function reloadToRecolourIosStatusBar() {
  if ((window.navigator as { standalone?: boolean }).standalone) window.location.reload()
}

export function watchTheme(): () => void {
  const query = window.matchMedia?.(LIGHT_QUERY)
  const onDevice = () => {
    if (getThemePreference() === 'system') applyTheme()
  }
  const onStorage = (event: StorageEvent) => {
    if (event.key === THEME_STORAGE_KEY) applyTheme()
  }
  query?.addEventListener('change', onDevice)
  window.addEventListener('storage', onStorage)
  return () => {
    query?.removeEventListener('change', onDevice)
    window.removeEventListener('storage', onStorage)
  }
}

function subscribe(listener: () => void) {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

function currentTheme(): Theme {
  return document.documentElement.dataset.theme === 'light' ? 'light' : 'dark'
}

export function useThemePreference(): [ThemePreference, (preference: ThemePreference) => void] {
  const preference = useSyncExternalStore(subscribe, getThemePreference, () => 'system' as const)
  return [preference, setThemePreference]
}

export function usePageTheme(): Theme {
  return useSyncExternalStore(subscribe, currentTheme, () => 'dark' as const)
}
