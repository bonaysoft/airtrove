export function normalizeReleaseBytes(value: number | null | undefined): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : null
}

export function storageExceedsCapacity(
  space: { totalBytes: number; usedBytes: number } | null,
  releaseBytes: number | null | undefined,
): boolean {
  if (!space) return false
  if (
    !Number.isFinite(space.totalBytes) ||
    space.totalBytes <= 0 ||
    !Number.isFinite(space.usedBytes) ||
    space.usedBytes < 0
  ) {
    return false
  }
  const needed = normalizeReleaseBytes(releaseBytes)
  if (needed === null) return space.usedBytes >= space.totalBytes
  return space.usedBytes + needed > space.totalBytes
}
