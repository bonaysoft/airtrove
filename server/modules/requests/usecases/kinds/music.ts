import { ResourceUpstreamError } from '@server/kernel/errors'
import { type AcquisitionKind, IndexerNotConfiguredError } from '@server/modules/acquisition'
import { type MusicLibraryKind, sourceSongKeyOf } from '@server/modules/library'
import { isPro } from '@server/modules/platform'
import { type FulfilmentRules, formatRank, isUpgrade, MUSIC_FORMATS } from '@shared/fulfilment-rules'
import { musicRequestTarget } from '@shared/media-key'
import { RequestItemInvalidError } from '../../errors'
import { fillingSongBySong, fulfilAlbumFromSources, fulfilSongRequest } from '../music-fulfilment'
import { ACTIVE_DOWNLOAD, waitingForFiling } from './fetch'
import type { RequestKind } from './kind'

function upgradeMusicRules(rules: FulfilmentRules, current: string | null): FulfilmentRules {
  const ceiling = formatRank('music', rules.automation.upgradeCeiling.music)
  const have = formatRank('music', current)
  const wanted = MUSIC_FORMATS.filter((format) => {
    const rank = formatRank('music', format)
    return rank > have && rank <= ceiling
  })
  const formats = (
    wanted.length > 0 ? wanted : [rules.automation.upgradeCeiling.music]
  ) as FulfilmentRules['music']['formats']
  return { ...rules, music: { ...rules.music, formats } }
}

export function createMusicRequestKind(library: MusicLibraryKind, acquisition: AcquisitionKind): RequestKind {
  return {
    id: 'music',
    requestKinds: ['music'],
    preview: { requestKind: 'music', mediaKey: null },

    requestedItem({ mediaKey, seasonNumber, bookFormat, sourceTrackId }) {
      const target = sourceTrackId ? 'song' : musicRequestTarget(mediaKey)
      if (!target) return null
      if (target === 'artist') throw new RequestItemInvalidError('An artist is followed, not requested.')
      if (seasonNumber !== undefined) throw new RequestItemInvalidError('Only a series takes a season.')
      if (bookFormat) throw new RequestItemInvalidError('Only a book takes a format.')
      return library.itemKey(mediaKey) ?? sourceSongKeyOf(mediaKey)
    },

    async describeRequested(deps, { mediaKey, sourceTrackId, albumKey }) {
      if (sourceTrackId) {
        if (musicRequestTarget(mediaKey) !== 'song') return sourceTrackId
        const ids = (await deps.libraryCatalog.itemIdsOf([mediaKey])).get(mediaKey)
        return ids?.[0] ?? sourceTrackId
      }
      if (musicRequestTarget(mediaKey) === 'song') {
        if (albumKey) {
          const track = await library.describeTrackOn(deps, albumKey, mediaKey)
          if (track) return track
        }
        const song = await library.recording(deps, mediaKey)
        if (!song.album) throw new RequestItemInvalidError('MusicBrainz lists this song on no album.')
        return library.itemOf(deps, mediaKey, { read: { song } })
      }
      const album = await library.album(deps, mediaKey)
      if (album.tracks.length === 0) throw new ResourceUpstreamError('Complete album details are unavailable.')
      return library.describeAlbum(deps, album)
    },

    alsoCompletedBy() {
      return []
    },

    async requestPlans(deps, request) {
      return request.itemType === 'Audio' ? [] : [await acquisition.searchPlan(deps, request, { bookFormat: 'ebook' })]
    },

    async fulfil(run) {
      if (run.request.itemType === 'Audio') return fulfilSongRequest(run)
      const downloads = await run.downloads()
      const [newest] = downloads
      if (newest?.resourceKind === 'release' && ACTIVE_DOWNLOAD.has(newest.status)) {
        await run.note({ fulfilment: null, fulfilmentMessage: null, lastSearchedAt: run.now, nextSearchAt: null })
        return { kind: 'skipped' }
      }
      if (fillingSongBySong(downloads)) {
        const held = await run.deps.musicLibraryRepo.listTracks(run.request.mediaKey)
        if (
          held.length > 0 ||
          downloads.some((item) => item.resourceKind === 'music_track' && ACTIVE_DOWNLOAD.has(item.status))
        ) {
          return fulfilAlbumFromSources(run, held)
        }
        if (await waitingForFiling(run, newest)) return { kind: 'skipped' }
      }
      let found: Awaited<ReturnType<typeof run.find>>
      try {
        found = await run.find(await this.requestPlans(run.deps, run.request))
      } catch (error) {
        if (error instanceof IndexerNotConfiguredError) return fulfilAlbumFromSources(run)
        throw error
      }
      if (!found.outcome.choice && found.outcome.answered) {
        const fromSources = await fulfilAlbumFromSources(run)
        if (fromSources.kind !== 'waiting') return fromSources
      }
      return run.take(found)
    },

    async followUp(run) {
      const { request, rules, now } = run
      const stop = async (nextSearchAt: number | null = null) => {
        await run.note({ fulfilment: null, fulfilmentMessage: null, lastSearchedAt: now, nextSearchAt })
        return { kind: 'skipped' } as const
      }
      if (request.itemType === 'Audio') return stop()
      if (!rules.automation.upgrade || (await this.followUpAt(run)) === null) return stop()
      if (!(await isPro(run.deps))) return stop()
      const current = request.release?.grade ?? null
      const plan = await acquisition.searchPlan(run.deps, request, { bookFormat: 'ebook' })
      const found = await run.search(plan, upgradeMusicRules(rules, current))
      if (!found.outcome.choice || !isUpgrade(rules, 'music', current, found.outcome.choice.grade)) {
        return stop(now + run.interval)
      }
      const download = await run.start(found, `${now}:upgrade`)
      await run.note({ fulfilment: null, fulfilmentMessage: null, lastSearchedAt: now, nextSearchAt: null })
      return { kind: 'started', downloadIds: [download.id] }
    },

    async followUpAt({ request, rules, now, interval }) {
      if (request.itemType === 'Audio') return null
      return rules.automation.upgrade &&
        isUpgrade(rules, 'music', request.release?.grade ?? null, rules.automation.upgradeCeiling.music)
        ? now + interval
        : null
    },

    downloadCategory() {
      return null
    },
  }
}
