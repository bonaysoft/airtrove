import { describe, expect, it } from 'vitest'
import { DEFAULT_PLAYER_PREFERENCES, readPlayerPreferences, writePlayerPreferences } from './player-preferences'

function memoryStorage() {
  const items = new Map<string, string>()
  return {
    getItem: (key: string) => items.get(key) ?? null,
    setItem: (key: string, value: string) => void items.set(key, value),
    items,
  }
}

describe('player preferences', () => {
  it('keeps volume, mute, speed, subtitle size and language [spec: playback/remember-preferences]', () => {
    const storage = memoryStorage()
    expect(readPlayerPreferences(storage)).toEqual(DEFAULT_PLAYER_PREFERENCES)
    const chosen = { volume: 0.4, muted: true, rate: 1.5, subtitleSize: 'large' as const, subtitleLanguage: 'zh' }
    writePlayerPreferences(chosen, storage)
    expect(readPlayerPreferences(storage)).toEqual(chosen)
  })

  it('falls back to the defaults on anything it did not write, and when storage is blocked', () => {
    const storage = memoryStorage()
    storage.setItem('player', '{"version":2,"volume":0.5}')
    expect(readPlayerPreferences(storage)).toEqual(DEFAULT_PLAYER_PREFERENCES)
    storage.setItem('player', 'not json')
    expect(readPlayerPreferences(storage)).toEqual(DEFAULT_PLAYER_PREFERENCES)
    storage.setItem('player', '{"version":1,"volume":7,"muted":false,"rate":1,"subtitleSize":"medium"}')
    expect(readPlayerPreferences(storage)).toEqual(DEFAULT_PLAYER_PREFERENCES)
    const blocked = {
      getItem: () => {
        throw new Error('blocked')
      },
      setItem: () => {
        throw new Error('blocked')
      },
    }
    expect(readPlayerPreferences(blocked)).toEqual(DEFAULT_PLAYER_PREFERENCES)
    expect(() => writePlayerPreferences(DEFAULT_PLAYER_PREFERENCES, blocked)).not.toThrow()
  })
})
