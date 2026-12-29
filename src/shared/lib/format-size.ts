const SIZE_UNITS = ['B', 'KB', 'MB', 'GB', 'TB', 'PB'] as const

function sizeUnit(bytes: number): number {
  let unit = 0
  while (unit < SIZE_UNITS.length - 1 && bytes >= 1024 ** (unit + 1)) unit += 1
  return unit
}

function sizeAmount(bytes: number, unit: number): string {
  const value = bytes / 1024 ** unit
  const digits = unit === 0 || value >= 100 ? 0 : value >= 1 ? 1 : 2
  return Number(value.toFixed(digits)).toLocaleString('en-US', { maximumFractionDigits: digits })
}

export function formatSize(bytes: number): string {
  const unit = sizeUnit(Math.max(0, bytes))
  return `${sizeAmount(Math.max(0, bytes), unit)} ${SIZE_UNITS[unit]}`
}

export function formatSizeLike(bytes: number, like: number): string {
  const unit = sizeUnit(Math.max(0, like))
  return `${sizeAmount(Math.max(0, bytes), unit)} ${SIZE_UNITS[unit]}`
}

export function formatSizeOf(used: number, total: number): string {
  const unit = sizeUnit(total)
  return `${sizeAmount(Math.max(0, used), unit)} / ${sizeAmount(total, unit)} ${SIZE_UNITS[unit]}`
}

export function formatSpeed(bytesPerSecond: number): string {
  return `${formatSize(bytesPerSecond)}/s`
}
