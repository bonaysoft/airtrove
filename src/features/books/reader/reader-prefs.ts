import { useCallback, useState } from 'react'
import { z } from 'zod'

export interface ReaderPrefs {
  fontSize: number
  lineHeight: number
  font: 'book' | 'serif' | 'sans'
  flow: 'paginated' | 'scrolled'
  speechRate: number
}

export const FONT_SIZES = [80, 90, 100, 115, 130, 150, 175] as const
export const LINE_HEIGHTS = [1.3, 1.6, 1.9] as const
export const SPEECH_RATES = [0.75, 1, 1.25, 1.5, 2] as const

export const DEFAULT_READER_PREFS: ReaderPrefs = {
  fontSize: 100,
  lineHeight: 1.6,
  font: 'book',
  flow: 'paginated',
  speechRate: 1,
}

const STORAGE_KEY = 'reader'
const stored = z.object({
  version: z.literal(1),
  fontSize: z.number().refine((value) => (FONT_SIZES as readonly number[]).includes(value)),
  lineHeight: z.number().refine((value) => (LINE_HEIGHTS as readonly number[]).includes(value)),
  font: z.enum(['book', 'serif', 'sans']),
  flow: z.enum(['paginated', 'scrolled']),
  speechRate: z
    .number()
    .refine((value) => (SPEECH_RATES as readonly number[]).includes(value))
    .default(1),
})

export function loadReaderPrefs(): ReaderPrefs {
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY)
    if (!raw) return DEFAULT_READER_PREFS
    const parsed = stored.safeParse(JSON.parse(raw))
    if (!parsed.success) return DEFAULT_READER_PREFS
    const { version: _, ...prefs } = parsed.data
    return prefs
  } catch {
    return DEFAULT_READER_PREFS
  }
}

function saveReaderPrefs(prefs: ReaderPrefs) {
  try {
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify({ version: 1, ...prefs }))
  } catch {}
}

export function useReaderPrefs(): [ReaderPrefs, (change: Partial<ReaderPrefs>) => void] {
  const [prefs, setPrefs] = useState(loadReaderPrefs)
  const update = useCallback((change: Partial<ReaderPrefs>) => {
    setPrefs((current) => {
      const next = { ...current, ...change }
      saveReaderPrefs(next)
      return next
    })
  }, [])
  return [prefs, update]
}
