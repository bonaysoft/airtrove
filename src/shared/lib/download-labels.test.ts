import { describe, expect, it } from 'vitest'
import { ApiError } from '@/shared/api'
import { downloadActionError } from './download-labels'

const t = (key: string, options?: Record<string, unknown>) => `${key}|${String(options?.name ?? '')}`

function storageFull(problem: Record<string, unknown>) {
  return new ApiError('detail', 409, { type: 'https://app.test/problems/storage-full', status: 409, ...problem })
}

describe('downloadActionError', () => {
  it('[spec: downloads/tasks/routing/storage-full-message] names a full storage', () => {
    const error = storageFull({
      storageName: 'Quark',
      usedBytes: 21_120_799_807,
      totalBytes: 10_737_418_240,
      releaseBytes: 3_573_558_811,
    })
    expect(downloadActionError(error, 'fallback', t)).toBe('downloadStorageFull|Quark')
  })

  it('[spec: downloads/tasks/routing/storage-full-message] names a storage without enough remaining space', () => {
    const error = storageFull({
      storageName: 'Quark',
      usedBytes: 8_000,
      totalBytes: 10_000,
      releaseBytes: 3_000,
    })
    expect(downloadActionError(error, 'fallback', t)).toBe('downloadStorageInsufficientSpace|Quark')
  })

  it('[spec: downloads/tasks/routing/storage-full-message] says full unless the room and release size prove otherwise', () => {
    for (const problem of [
      { storageName: 'Quark', usedBytes: 10_000, totalBytes: 10_000, releaseBytes: 3_000 },
      { storageName: 'Quark', usedBytes: 8_000, totalBytes: 10_000, releaseBytes: null },
      { storageName: 'Quark', usedBytes: 8_000, totalBytes: 10_000, releaseBytes: '3000' },
      { storageName: 'Quark', usedBytes: null, totalBytes: 10_000, releaseBytes: 3_000 },
      { storageName: 'Quark', usedBytes: 8_000, totalBytes: null, releaseBytes: 3_000 },
    ]) {
      expect(downloadActionError(storageFull(problem), 'fallback', t)).toBe('downloadStorageFull|Quark')
    }
  })

  it('[spec: downloads/tasks/routing/storage-full-message] falls back to the message for other failures or unnamed storages', () => {
    expect(downloadActionError(storageFull({ usedBytes: 1, totalBytes: 2 }), 'fallback', t)).toBe('detail')
    expect(downloadActionError(storageFull({ storageName: '   ' }), 'fallback', t)).toBe('detail')
    expect(
      downloadActionError(
        new ApiError('other', 409, { type: 'https://app.test/problems/download-conflict' }),
        'fallback',
        t,
      ),
    ).toBe('other')
    expect(downloadActionError(new Error('boom'), 'fallback', t)).toBe('boom')
    expect(downloadActionError('unknown', 'fallback', t)).toBe('fallback')
  })
})
