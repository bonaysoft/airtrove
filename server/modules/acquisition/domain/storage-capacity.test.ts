import { describe, expect, it } from 'vitest'
import { normalizeReleaseBytes, storageExceedsCapacity } from './storage-capacity'

describe('storage capacity', () => {
  it('[spec: downloads/tasks/routing/refused-when-storage-full] normalizes only a positive finite release size', () => {
    expect(normalizeReleaseBytes(3_573_558_811)).toBe(3_573_558_811)
    expect(normalizeReleaseBytes(1)).toBe(1)
    for (const value of [null, undefined, 0, -1, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
      expect(normalizeReleaseBytes(value)).toBeNull()
    }
  })

  it('[spec: downloads/tasks/routing/refused-when-storage-full] refuses a storage already over capacity', () => {
    expect(storageExceedsCapacity({ totalBytes: 10_737_418_240, usedBytes: 21_120_799_807 }, 3_573_558_811)).toBe(true)
  })

  it('[spec: downloads/tasks/routing/refused-when-storage-full] refuses a release that does not fit the remaining room', () => {
    expect(storageExceedsCapacity({ totalBytes: 10_000, usedBytes: 8_000 }, 2_001)).toBe(true)
    expect(storageExceedsCapacity({ totalBytes: 10_000, usedBytes: 0 }, 10_001)).toBe(true)
  })

  it('[spec: downloads/tasks/routing/refused-when-storage-full] allows an exact fit and a release with room to spare', () => {
    expect(storageExceedsCapacity({ totalBytes: 10_000, usedBytes: 8_000 }, 2_000)).toBe(false)
    expect(storageExceedsCapacity({ totalBytes: 10_000, usedBytes: 2_000 }, 3_000)).toBe(false)
    expect(storageExceedsCapacity({ totalBytes: 10_000, usedBytes: 0 }, 10_000)).toBe(false)
  })

  it('[spec: downloads/tasks/routing/refused-when-storage-full] refuses an unknown release size only while the storage is already full', () => {
    for (const releaseBytes of [null, undefined, 0, -1, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(storageExceedsCapacity({ totalBytes: 10_000, usedBytes: 10_000 }, releaseBytes)).toBe(true)
      expect(storageExceedsCapacity({ totalBytes: 10_000, usedBytes: 21_000 }, releaseBytes)).toBe(true)
      expect(storageExceedsCapacity({ totalBytes: 10_000, usedBytes: 9_999 }, releaseBytes)).toBe(false)
    }
  })

  it('[spec: downloads/tasks/routing/refused-when-storage-full] allows the download when the storage capacity is unknown or corrupt', () => {
    expect(storageExceedsCapacity(null, 3_000)).toBe(false)
    for (const space of [
      { totalBytes: 0, usedBytes: 0 },
      { totalBytes: -10, usedBytes: 0 },
      { totalBytes: Number.NaN, usedBytes: 0 },
      { totalBytes: Number.POSITIVE_INFINITY, usedBytes: 0 },
      { totalBytes: 10_000, usedBytes: -1 },
      { totalBytes: 10_000, usedBytes: Number.NaN },
      { totalBytes: 10_000, usedBytes: Number.POSITIVE_INFINITY },
    ]) {
      expect(storageExceedsCapacity(space, 3_000)).toBe(false)
      expect(storageExceedsCapacity(space, null)).toBe(false)
    }
  })
})
