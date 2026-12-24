import type { PlaybackSegment } from '@shared/types/shelf'

export const SEEK_STEP_SECONDS = 10
export const NEXT_UP_LEAD_SECONDS = 30
export const NEXT_UP_COUNTDOWN_SECONDS = 8
export const REPORT_INTERVAL_MS = 10_000

export type PlayerCommand =
  | { type: 'toggle-play' }
  | { type: 'seek-by'; seconds: number }
  | { type: 'volume-by'; delta: number }
  | { type: 'toggle-mute' }
  | { type: 'toggle-fullscreen' }
  | { type: 'cycle-subtitles' }
  | { type: 'next-episode' }
  | { type: 'skip-intro' }
  | { type: 'escape' }
  | { type: 'seek-to-share'; share: number }
  | { type: 'speed'; direction: 'up' | 'down' }

export function commandForKey(
  event: Pick<KeyboardEvent, 'key' | 'metaKey' | 'ctrlKey' | 'altKey'>,
): PlayerCommand | null {
  if (event.metaKey || event.ctrlKey || event.altKey) return null
  if (/^[0-9]$/.test(event.key)) return { type: 'seek-to-share', share: Number(event.key) / 10 }
  switch (event.key) {
    case ' ':
    case 'k':
    case 'K':
      return { type: 'toggle-play' }
    case 'ArrowLeft':
    case 'j':
    case 'J':
      return { type: 'seek-by', seconds: -SEEK_STEP_SECONDS }
    case 'ArrowRight':
    case 'l':
    case 'L':
      return { type: 'seek-by', seconds: SEEK_STEP_SECONDS }
    case 'ArrowUp':
      return { type: 'volume-by', delta: 0.1 }
    case 'ArrowDown':
      return { type: 'volume-by', delta: -0.1 }
    case 'm':
    case 'M':
      return { type: 'toggle-mute' }
    case 'f':
    case 'F':
      return { type: 'toggle-fullscreen' }
    case 'c':
    case 'C':
      return { type: 'cycle-subtitles' }
    case 'n':
    case 'N':
      return { type: 'next-episode' }
    case 's':
    case 'S':
      return { type: 'skip-intro' }
    case 'Escape':
      return { type: 'escape' }
    case '>':
      return { type: 'speed', direction: 'up' }
    case '<':
      return { type: 'speed', direction: 'down' }
    default:
      return null
  }
}

export function inIntro(time: number, intro: PlaybackSegment | null): boolean {
  return intro !== null && time >= intro.start && time < intro.end - 1
}

export function nextUpStart(duration: number, credits: PlaybackSegment | null): number | null {
  if (credits && credits.start > 0 && (!duration || credits.start < duration)) return credits.start
  if (!Number.isFinite(duration) || duration <= NEXT_UP_LEAD_SECONDS * 2) return null
  return duration - NEXT_UP_LEAD_SECONDS
}

export function bufferedShares(
  ranges: ReadonlyArray<readonly [number, number]>,
  duration: number,
): Array<[number, number]> {
  if (!duration || !Number.isFinite(duration)) return []
  return ranges.map(([start, end]) => [clampShare(start / duration), clampShare(end / duration)])
}

export function clampShare(value: number): number {
  return Math.min(1, Math.max(0, Number.isFinite(value) ? value : 0))
}

export function nextInCycle<T>(values: readonly T[], current: T): T {
  if (values.length === 0) return current
  const index = values.indexOf(current)
  return values[(index + 1) % values.length] as T
}

export function stepRate(rates: readonly number[], current: number, direction: 'up' | 'down'): number {
  const sorted = [...rates].sort((a, b) => a - b)
  const next =
    direction === 'up' ? sorted.find((rate) => rate > current) : sorted.reverse().find((rate) => rate < current)
  return next ?? current
}

export function rateLabel(rate: number): string {
  return rate === 1 ? '' : `${Number(rate.toFixed(2))}×`
}

export function pictureBottomInset(
  box: { width: number; height: number },
  picture: { width: number; height: number },
): number {
  if (!(box.width > 0 && box.height > 0 && picture.width > 0 && picture.height > 0)) return 0
  const fittedHeight = Math.min(box.height, (box.width * picture.height) / picture.width)
  return (box.height - fittedHeight) / 2
}
