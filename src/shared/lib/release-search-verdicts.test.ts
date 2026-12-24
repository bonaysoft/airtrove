import type { IngestDestinationSummary } from '@shared/types/acquisition'
import type { StorageDirectoryKey } from '@shared/types/storage'
import { describe, expect, it } from 'vitest'
import { automaticDestination } from '@/shared/lib/release-search-verdicts'

function drive(storageId: string, isDefault: boolean, automaticFor: StorageDirectoryKey[]): IngestDestinationSummary {
  return {
    storageId,
    name: storageId,
    kind: 'quark',
    isDefault,
    automaticFor,
    capabilities: { storageKind: 'quark', transfersShares: true, instantSources: [] },
  }
}

describe('the drive a search by hand orders its matches for', () => {
  const drives = [drive('default', true, []), drive('films', false, ['movie']), drive('audio', false, ['audiobook'])]

  it('is the drive an automatic search for the work would use [spec: requests/manual-ingest-methods]', () => {
    expect(automaticDestination(drives, { kind: 'movie' })?.storageId).toBe('films')
    expect(automaticDestination(drives, { kind: 'book', bookFormat: 'audiobook' })?.storageId).toBe('audio')
  })

  it('falls back to the default drive when no drive is automatic for the work [spec: requests/manual-ingest-methods]', () => {
    expect(automaticDestination(drives, { kind: 'tv' })?.storageId).toBe('default')
    expect(automaticDestination([], { kind: 'tv' })).toBeNull()
  })
})
