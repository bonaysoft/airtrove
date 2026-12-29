export function transferPercent(movedBytes: number, totalBytes: number | null): number | null {
  return totalBytes ? Math.min(100, Math.floor((movedBytes / totalBytes) * 100)) : null
}

export function minutesLeft(movedBytes: number, totalBytes: number | null, bytesPerSecond: number): number | null {
  if (totalBytes === null || bytesPerSecond <= 0) return null
  return Math.max(1, Math.ceil(Math.max(0, totalBytes - movedBytes) / bytesPerSecond / 60))
}
