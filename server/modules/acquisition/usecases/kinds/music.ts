import { NoArchivableFilesError } from '@server/kernel/errors'
import { isAlbumKey, type MusicLibraryKind } from '@server/modules/library'
import { creditNames, readMusicAlbum, readMusicRecording } from '@server/modules/metadata'
import type { ReleaseSubject } from '@shared/fulfilment-rules'
import { airMetaIdOf } from '@shared/media-key'
import { musicBrainzId } from '@shared/music-external-ids'
import { otherNameQueries, writtenVariants } from '@shared/release-names'
import type { MusicAlbumDetails } from '@shared/types/metadata'
import { performingArtists } from '../../domain/compilation-artists'
import type { WantedSong } from '../../ports'
import { albumWork } from './album-archive'
import type { AcquisitionKind, SearchPlan } from './kind'

export function createMusicAcquisitionKind(library: MusicLibraryKind): AcquisitionKind {
  return {
    id: 'music',

    async archiveSubject(deps, download) {
      let albumKey = download.resourceKey
      let songKey = download.spec.songKey ?? null
      if (airMetaIdOf(download.resourceKey, 'song')) {
        const recording = await readMusicRecording(deps, download.resourceKey).catch(() => null)
        if (!recording?.album) throw new NoArchivableFilesError()
        albumKey = recording.album.mediaKey
        songKey = download.resourceKey
      } else if (!isAlbumKey(albumKey)) return null

      const album = await readMusicAlbum(deps, albumKey).catch(() => null)
      if (
        !album ||
        (!album.preferredRelease && musicBrainzId(album.externalIds, 'release-group')) ||
        album.degraded ||
        !album.title.trim() ||
        !album.artist?.trim() ||
        /^unknown artist$/iu.test(album.artist.trim())
      ) {
        throw new NoArchivableFilesError()
      }
      const catalog = await library.album(deps, albumKey, album)
      const { tracks } = catalog
      const positions = new Set(tracks.map((track) => `${track.discNumber}/${track.trackNumber}`))
      const matchingTracks = songKey ? tracks.filter((track) => track.songKey === songKey) : []
      if (
        !tracks.length ||
        positions.size !== tracks.length ||
        tracks.some(
          (track) =>
            !track.title.trim() ||
            !Number.isInteger(track.discNumber) ||
            track.discNumber < 1 ||
            track.discNumber > 99 ||
            !Number.isInteger(track.trackNumber) ||
            track.trackNumber < 1 ||
            track.trackNumber > 999,
        ) ||
        (songKey && matchingTracks.length !== 1)
      ) {
        throw new NoArchivableFilesError()
      }
      if (!catalog.known) await library.describeAlbum(deps, catalog).catch(() => undefined)
      const sourceTrack = songKey ? matchingTracks[0] : undefined
      return albumWork({
        title: album.title,
        artist: album.artist,
        year: album.releaseYear ? Number(album.releaseYear) : null,
        ...albumNames(album),
        releaseTitle: download.spec.title ?? '',
        tracks,
        songKey,
        sourceTrack,
      })
    },

    async searchPlan(deps, work) {
      const album = await readMusicAlbum(deps, work.mediaKey)
      const query = [album.artist, album.title].filter(Boolean).join(' ')
      const subject: ReleaseSubject = {
        ...albumNames(album),
        year: album.releaseYear,
        imdbId: null,
        tmdbId: null,
      }
      const others = otherNameQueries({
        title: album.title,
        creator: album.artist ?? null,
        titleNames: [
          ...(album.names ?? []),
          ...(album.aliases ?? []).map(({ name, ...alias }) => ({ value: name, ...alias })),
        ],
        creatorNames: album.artists.flatMap(({ names }) => names ?? []),
        order: 'creator-title',
      })
      return {
        display: { title: album.title, year: album.releaseYear, imageUrl: album.coverArt.frontThumbnailUrl ?? null },
        mediaKind: 'music',
        target: { kind: 'music', musicUnit: 'album', subject },
        inputs: [
          ...[query, ...others].map((text) => ({
            query: text,
            intent: {
              kind: 'album' as const,
              artist: text === query ? (album.artist ?? undefined) : undefined,
              title: text === query ? album.title : text,
            },
            searchType: 'audiosearch' as const,
            categories: [3000, 3040],
          })),
          { query, searchType: 'audiosearch', broadFallback: true },
        ],
        unreleased: false,
      }
    },
  }
}

export function songSearchPlan(song: WantedSong): SearchPlan | null {
  if (!song.albumKey) return null
  // [spec: music/get/compilation-placeholder-artist]
  const artists = performingArtists(song.artists)
  const query = [artists[0], song.title].filter(Boolean).join(' ')
  return {
    display: { title: song.title, year: null, imageUrl: null },
    mediaKind: 'music',
    target: {
      kind: 'music',
      musicUnit: 'song',
      lengthMs: song.lengthMs,
      subject: {
        titles: writtenVariants([song.title]),
        creators: writtenVariants(artists),
        year: null,
        imdbId: null,
        tmdbId: null,
      },
    },
    inputs: [
      {
        query,
        searchType: 'audiosearch',
        categories: [3000, 3040],
        intent: { kind: 'song', ...(artists[0] ? { artist: artists[0] } : {}), title: song.title },
      },
      { query, searchType: 'audiosearch', broadFallback: true },
    ],
    unreleased: false,
    fileAs: { mediaKey: song.albumKey, songKey: song.songKey },
  }
}

function albumNames(album: MusicAlbumDetails): { titles: string[]; creators: string[] } {
  return {
    titles: writtenVariants([
      album.title,
      ...(album.names ?? []).map(({ value }) => value),
      ...(album.aliases ?? []).map(({ name }) => name),
    ]),
    creators: writtenVariants([album.artist, ...creditNames(album.artists)]),
  }
}
