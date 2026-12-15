export const MAX_LYRICS_BYTES = 64 * 1024

export interface LyricLine {
  startMs: number | null
  text: string
}

const STAMP = /\[(\d{1,3}):(\d{1,2}(?:[.:]\d{1,3})?)\]/g
const LEADING_STAMPS = /^(?:\s*\[\d{1,3}:\d{1,2}(?:[.:]\d{1,3})?\])+/
const OFFSET = /^\s*\[offset:\s*([+-]?\d+)\s*\]\s*$/im

function stampMs(minutes: string, seconds: string): number {
  const [whole, fraction = ''] = seconds.replace(':', '.').split('.')
  return Number(minutes) * 60_000 + Number(whole) * 1000 + Math.round(Number(`0.${fraction || '0'}`) * 1000)
}

export function isSyncedLyrics(text: string): boolean {
  return text.split(/\r?\n/).some((line) => {
    const stamps = LEADING_STAMPS.exec(line)
    return stamps !== null && line.slice(stamps[0].length).trim() !== ''
  })
}

export function parseLyrics(text: string): LyricLine[] {
  const lines = text.replace(/^﻿/, '').split(/\r?\n/)
  if (!isSyncedLyrics(text)) {
    const plain = lines.map((line) => line.trimEnd())
    while (plain.length && !plain[0].trim()) plain.shift()
    while (plain.length && !plain.at(-1)?.trim()) plain.pop()
    return plain.map((line) => ({ startMs: null, text: line }))
  }
  const offset = Number(OFFSET.exec(text)?.[1] ?? 0)
  const timed: { startMs: number; text: string }[] = []
  for (const line of lines) {
    const stamps = LEADING_STAMPS.exec(line)
    if (!stamps) continue
    const words = line.slice(stamps[0].length).trim()
    for (const [, minutes, seconds] of stamps[0].matchAll(STAMP)) {
      timed.push({ startMs: Math.max(0, stampMs(minutes, seconds) - offset), text: words })
    }
  }
  return timed.sort((a, b) => a.startMs - b.startMs)
}

export function lyricLineAt(lines: readonly LyricLine[], positionMs: number): number {
  let current = -1
  for (const [index, line] of lines.entries()) {
    if (line.startMs === null || line.startMs > positionMs) break
    current = index
  }
  return current
}
