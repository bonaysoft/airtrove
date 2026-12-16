import { MetadataBusyError } from '@server/kernel/errors'
import { describe, expect, it, vi } from 'vitest'
import { mediaKeyOfIds, PROVIDERS } from '../domain/item-keys'
import type { FileSource, LibraryKindDeps } from './kinds/kind'
import { standaloneRecording } from './standalone-recording'

const id = '019ff41a-7da6-708f-8b05-44d4d0373687'
const musicbrainzRecording = 'a9cc7915-87ce-4b87-a788-cf7551d30687'
const song = {
  id,
  externalIds: [{ source: 'musicbrainz', type: 'recording', id: musicbrainzRecording }],
  title: '达拉崩吧',
  artists: [{ name: '咻咻满' }],
  durationMs: 242000,
  isrcs: ['GBABC2300001'],
}
type Scan = Extract<FileSource, { from: 'scan' }>
function setup(
  tags: Awaited<ReturnType<NonNullable<Scan['audioEvidence']>>>,
  path = 'Music/咻咻满/未收录/01 达拉崩吧.flac',
) {
  const recordings = vi.fn(async () => [song])
  const deps = {
    composedMusicSearch: {
      recordings: async (...args: unknown[]) => {
        const items = await recordings(...(args as []))
        return { items, total: items.length, totalPages: 1 }
      },
    },
    scannedFiles: { read: () => ({ creator: '咻咻满', title: '未收录' }) },
  } as unknown as LibraryKindDeps
  const file: Scan = {
    from: 'scan',
    root: '',
    collectionType: 'music',
    media: null,
    path,
    audioEvidence: async () => tags,
  }
  return { file, deps, recordings }
}
describe('standalone recordings', () => {
  it('uses credited names and duration without inventing a release', async () => {
    const { file, deps, recordings } = setup({
      title: '達拉崩吧',
      artists: ['咻咻滿'],
      album: '单曲',
      durationMs: 242423,
    })
    expect(await standaloneRecording(deps, file)).toEqual({
      collection: 'music',
      mediaInfo: { originalAlbum: '单曲', durationMs: 242423 },
      items: [
        {
          key: { type: 'Audio', provider: PROVIDERS.airmetaStandaloneSong, externalId: id },
          externalIds: [{ provider: PROVIDERS.musicbrainzRecording, externalId: musicbrainzRecording }],
          card: {
            title: '达拉崩吧',
            runtimeTicks: 2420000000,
            details: { creators: ['咻咻满'] },
          },
        },
      ],
    })
    expect(recordings).toHaveBeenCalledWith({ title: '達拉崩吧', artist: '咻咻滿' }, 1, undefined)
    expect(mediaKeyOfIds('Audio', [{ provider: PROVIDERS.airmetaStandaloneSong, externalId: id }])).toBe(
      `airmeta:song:${id}`,
    )
  })
  it('uses the code even when duration is unavailable and never replaces a conflicting code with a title search', async () => {
    const { file, deps, recordings } = setup({ isrcs: song.isrcs })
    expect(await standaloneRecording(deps, file)).not.toBeNull()
    expect(recordings).toHaveBeenCalledWith({ isrc: song.isrcs[0] }, 1, undefined)
    file.audioEvidence = async () => ({ isrcs: ['GBABC2300002'], durationMs: 242000 })
    expect(await standaloneRecording(deps, file)).toBeNull()
    expect(recordings).toHaveBeenCalledTimes(2)
  })
  it('requires all ISRC lookups to support the same identity', async () => {
    const second = { ...song, isrcs: ['GBABC2300002'] }
    const { file, deps, recordings } = setup({ isrcs: [...song.isrcs, ...second.isrcs] })
    recordings.mockResolvedValueOnce([song]).mockResolvedValueOnce([second])
    expect(await standaloneRecording(deps, file)).not.toBeNull()
    recordings.mockResolvedValueOnce([song]).mockResolvedValueOnce([{ ...second, id: 'another' }])
    expect(await standaloneRecording(deps, file)).toBeNull()
  })
  it('accepts a storage duration and the names in a filename when tags are absent', async () => {
    const { file, deps } = setup({}, 'Music/咻咻满 - 达拉崩吧.flac')
    file.media = {
      durationSeconds: 242,
      width: null,
      height: null,
      videoCodec: null,
      audioCodec: null,
      audioChannels: null,
    }
    expect(await standaloneRecording(deps, file)).not.toBeNull()
  })
  it('leaves insufficient or contradictory evidence alone', async () => {
    const { file, deps, recordings } = setup({})
    expect(await standaloneRecording(deps, file)).toBeNull()
    file.audioEvidence = async () => ({ durationMs: 242000, title: '达拉崩吧' })
    file.path = 'Music/达拉崩吧 (Live).flac'
    expect(await standaloneRecording(deps, file)).toBeNull()
    expect(recordings).not.toHaveBeenCalled()
  })
  it.each([
    '咻咻满 - 达拉崩吧 (Demo)',
    '咻咻满 - 达拉崩吧 (Radio Edit)',
    '咻咻满 - 达拉崩吧 (feat. B)',
    'B - 达拉崩吧',
  ])('rejects conflicting filename %s', async (name) => {
    const { file, deps } = setup({ title: '达拉崩吧', artists: ['咻咻满'], durationMs: 242000 }, `Music/${name}.flac`)
    expect(await standaloneRecording(deps, file)).toBeNull()
  })
  it('defers a busy recording search without replaying the entire listing', async () => {
    const { file, deps, recordings } = setup({ durationMs: 242000 })
    file.memo = new Map()
    recordings.mockRejectedValueOnce(new MetadataBusyError(30))
    await expect(standaloneRecording(deps, file)).rejects.not.toBeInstanceOf(MetadataBusyError)
    await expect(standaloneRecording(deps, file)).rejects.toThrow('waiting to retry')
    expect(recordings).toHaveBeenCalledOnce()
    file.memo.recordingRetryAt = Date.now() - 1
    expect(await standaloneRecording(deps, file)).not.toBeNull()
  })
  it('keeps a lookup failure available for repair', async () => {
    const { file, deps, recordings } = setup({ durationMs: 242000 })
    recordings.mockRejectedValueOnce(new Error('unavailable'))
    await expect(standaloneRecording(deps, file)).rejects.toThrow('unavailable')
  })
})
