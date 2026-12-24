import { z } from 'zod'

export const SUBTITLE_SIZES = ['small', 'medium', 'large'] as const
export type SubtitleSize = (typeof SUBTITLE_SIZES)[number]

export interface PlayerPreferences {
  volume: number
  muted: boolean
  rate: number
  subtitleSize: SubtitleSize
  subtitleLanguage?: string
}

export const DEFAULT_PLAYER_PREFERENCES: PlayerPreferences = {
  volume: 1,
  muted: false,
  rate: 1,
  subtitleSize: 'medium',
}

export const SUBTITLES_OFF = 'off'

const STORAGE_KEY = 'player'

const storedSchema = z.object({
  version: z.literal(1),
  volume: z.number().min(0).max(1),
  muted: z.boolean(),
  rate: z.number().min(0.25).max(4),
  subtitleSize: z.enum(SUBTITLE_SIZES),
  subtitleLanguage: z.string().min(1).optional(),
})

export function readPlayerPreferences(storage: Pick<Storage, 'getItem'> | null = browserStorage()): PlayerPreferences {
  try {
    const parsed = storedSchema.safeParse(JSON.parse(storage?.getItem(STORAGE_KEY) ?? 'null'))
    if (!parsed.success) return DEFAULT_PLAYER_PREFERENCES
    const { version: _version, ...preferences } = parsed.data
    return preferences
  } catch {
    return DEFAULT_PLAYER_PREFERENCES
  }
}

export function writePlayerPreferences(
  preferences: PlayerPreferences,
  storage: Pick<Storage, 'setItem'> | null = browserStorage(),
): void {
  try {
    storage?.setItem(STORAGE_KEY, JSON.stringify({ version: 1, ...preferences }))
  } catch {}
}

function browserStorage(): Storage | null {
  try {
    return typeof window === 'undefined' ? null : window.localStorage
  } catch {
    return null
  }
}
