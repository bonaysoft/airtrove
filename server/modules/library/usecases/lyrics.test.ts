import { MetadataBusyError, ResourceNotFoundError } from '@server/kernel/errors'
import { describe, expect, it, vi } from 'vitest'
import { LYRICS_FAILED_RETRY_MS, LYRICS_MISSING_RETRY_MS } from '../domain/lyrics'
import type { KeptLyrics } from '../ports'
import type { LibraryDeps } from './deps'
import { readTrackLyrics } from './lyrics'

const storage = vi.hoisted(() => ({
  openStoredFile: vi.fn(),
  readAudioEvidence: vi.fn(),
  resolveStorageConfig: vi.fn(async () => ({ config: { kind: 's3' } })),
}))
vi.mock('@server/modules/storage', () => storage)

const RECORDING = 'bb417a2d-761d-4be5-b8b2-6445f1237844'
const NOW = 1_800_000_000_000
const track = {
  id: 'f'.repeat(32),
  storageId: 'storage-1',
  objectKey: 'Music/Stefanie/Backlight.FLAC',
  fileName: 'Backlight.FLAC',
  sizeBytes: 20_000_000,
  recordingKey: `musicbrainz:recording:${RECORDING}`,
}
const synced = '[00:01.00]逆光'
const airmeta = { source: 'netease' as const, synced: true, text: synced, translation: '[00:01.00]Backlight' }

function fixture({
  sidecar = new Response(null, { status: 404 }),
  tags = {},
  recording = vi.fn(async () => airmeta as typeof airmeta | null),
  kept = null as KeptLyrics | null,
  held = track as typeof track | null,
}: {
  sidecar?: Response | Error
  tags?: { lyrics?: string } | Error
  recording?: ReturnType<typeof vi.fn>
  kept?: KeptLyrics | null
  held?: typeof track | null
} = {}) {
  storage.openStoredFile.mockReset().mockResolvedValue({ kind: 'redirect', location: 'https://s3.test/lrc' })
  storage.readAudioEvidence.mockReset().mockImplementation(async () => {
    if (tags instanceof Error) throw tags
    return tags
  })
  const proxy = vi.fn(async () => {
    if (sidecar instanceof Error) throw sidecar
    return sidecar
  })
  const keep = vi.fn(async () => {})
  const deps = {
    musicLibraryRepo: { getFile: vi.fn(async () => held) },
    trackLyricsRepo: { get: vi.fn(async () => kept), keep },
    storedFileProxy: { fetch: proxy },
    storageGateways: { s3: {} },
    recordingLyrics: { lyrics: recording },
  } as never as LibraryDeps
  return { deps, keep, proxy, recording }
}

const read = (deps: LibraryDeps) => readTrackLyrics(deps, 'secret', track.id, NOW)

describe("a song's lyrics [spec: music/lyrics/file-first]", () => {
  it('reads the sidecar .lrc beside the file before anything else', async () => {
    const { deps, keep, recording } = fixture({ sidecar: new Response(`﻿${synced}\r\n`), tags: { lyrics: 'tag' } })
    await expect(read(deps)).resolves.toEqual({ source: 'sidecar', synced: true, text: synced })
    expect(storage.openStoredFile).toHaveBeenCalledWith(deps, 'secret', {
      storageId: 'storage-1',
      objectKey: 'Music/Stefanie/Backlight.lrc',
      located: true,
    })
    expect(storage.readAudioEvidence).not.toHaveBeenCalled()
    expect(recording).not.toHaveBeenCalled()
    expect(keep).toHaveBeenCalledWith(track.id, 'music/stefanie/backlight', {
      state: 'found',
      lyrics: { source: 'sidecar', synced: true, text: synced },
      checkedAt: NOW,
    })
  })

  it('reads the tags when there is no sidecar, and AirMeta when the file has none', async () => {
    const tagged = fixture({ tags: { lyrics: 'Plain words\nSecond line' } })
    await expect(read(tagged.deps)).resolves.toEqual({
      source: 'tags',
      synced: false,
      text: 'Plain words\nSecond line',
    })
    expect(storage.readAudioEvidence).toHaveBeenCalledWith(
      {},
      { kind: 's3' },
      {
        key: track.objectKey,
        name: track.fileName,
        sizeBytes: track.sizeBytes,
      },
    )
    expect(tagged.recording).not.toHaveBeenCalled()

    const none = fixture({ sidecar: new Response(null, { status: 403 }), tags: { lyrics: '  ' } })
    await expect(read(none.deps)).resolves.toEqual(airmeta)
    expect(none.recording).toHaveBeenCalledWith(RECORDING)
  })

  it('has none for a song with no recording and no lyrics of its own', async () => {
    const { deps, keep, recording } = fixture({ held: { ...track, recordingKey: null as never } })
    await expect(read(deps)).rejects.toBeInstanceOf(ResourceNotFoundError)
    expect(recording).not.toHaveBeenCalled()
    expect(keep).toHaveBeenCalledWith(track.id, expect.anything(), {
      state: 'missing',
      checkedAt: NOW,
      retryAt: NOW + LYRICS_MISSING_RETRY_MS,
    })
  })

  it('answers not found for a track the library does not hold', async () => {
    await expect(read(fixture({ held: null }).deps)).rejects.toThrow('Track not found.')
  })

  it('skips a file it cannot read and still asks AirMeta', async () => {
    const { deps } = fixture({ sidecar: new Response(null, { status: 500 }), tags: new Error('storage down') })
    await expect(read(deps)).resolves.toEqual(airmeta)
    const unsupported = fixture({ tags: {} })
    storage.openStoredFile.mockResolvedValue({ kind: 'missing' })
    await expect(read(unsupported.deps)).resolves.toEqual(airmeta)
    expect(unsupported.proxy).not.toHaveBeenCalled()
  })

  it('skips a sidecar too large to be lyrics', async () => {
    const huge = new Response('x', { headers: { 'Content-Length': String(1024 * 1024) } })
    await expect(read(fixture({ sidecar: huge }).deps)).resolves.toEqual(airmeta)
  })
})

describe('kept lyrics [spec: music/lyrics/kept]', () => {
  it('serves what was kept without reading the file or AirMeta', async () => {
    const lyrics = { source: 'tags' as const, synced: false, text: 'Words' }
    const { deps, keep, recording } = fixture({ kept: { state: 'found', lyrics, checkedAt: 1 } })
    await expect(read(deps)).resolves.toEqual(lyrics)
    expect(storage.openStoredFile).not.toHaveBeenCalled()
    expect(recording).not.toHaveBeenCalled()
    expect(keep).not.toHaveBeenCalled()
  })

  it('looks again for a song with none only once its retry time has passed', async () => {
    const waiting = fixture({ kept: { state: 'missing', checkedAt: 1, retryAt: NOW + 1 } })
    await expect(read(waiting.deps)).rejects.toBeInstanceOf(ResourceNotFoundError)
    expect(waiting.recording).not.toHaveBeenCalled()
    const due = fixture({ kept: { state: 'missing', checkedAt: 1, retryAt: NOW } })
    await expect(read(due.deps)).resolves.toEqual(airmeta)
  })

  it('keeps a failed read for an hour and passes AirMeta busy on without keeping it', async () => {
    const failed = fixture({
      recording: vi.fn(async () => {
        throw new Error('502')
      }),
    })
    await expect(read(failed.deps)).rejects.toBeInstanceOf(ResourceNotFoundError)
    expect(failed.keep).toHaveBeenCalledWith(track.id, expect.anything(), {
      state: 'failed',
      checkedAt: NOW,
      retryAt: NOW + LYRICS_FAILED_RETRY_MS,
    })
    const busy = fixture({
      recording: vi.fn(async () => {
        throw new MetadataBusyError(30)
      }),
    })
    await expect(read(busy.deps)).rejects.toBeInstanceOf(MetadataBusyError)
    expect(busy.keep).not.toHaveBeenCalled()
  })
})
