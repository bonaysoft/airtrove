import { NoArchivableFilesError, rethrowAsMetadataBusy } from '@server/kernel/errors'
import { isAlbumKey, type MusicLibraryKind } from '@server/modules/library'
import { creditNames, readMusicAlbum, readMusicRecording } from '@server/modules/metadata'
import type { ReleaseSubject } from '@shared/fulfilment-rules'
import { airMetaIdOf } from '@shared/media-key'
import { musicBrainzId } from '@shared/music-external-ids'
import { otherNameQueries, writtenVariants } from '@shared/release-names'
import type { MusicAlbumDetails, MusicRecordingDetails } from '@shared/types/metadata'
import { isPlaceholderArtist, performingArtists, performingCredits } from '../../domain/placeholder-artists'
import type { WantedSong } from '../../ports'
import { albumWork } from './album-archive'
import type { AcquisitionKind, SearchPlan } from './kind'

export function createMusicAcquisitionKind(library: MusicLibraryKind): AcquisitionKind {
  return {
    id: 'music',

    async archiveSubject(deps, subject) {
      let albumKey = subject.resourceKey
      let songKey = subject.spec.songKey ?? null
      if (airMetaIdOf(subject.resourceKey, 'song')) {
        const recording = await readMusicRecording(deps, subject.resourceKey).catch(rethrowAsMetadataBusy)
        if (!recording.album) throw new NoArchivableFilesError()
        albumKey = recording.album.mediaKey
        songKey = subject.resourceKey
      } else if (!isAlbumKey(albumKey)) return null

      const album = await readMusicAlbum(deps, albumKey).catch(rethrowAsMetadataBusy)
      if (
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
        releaseTitle: subject.spec.title ?? '',
        tracks,
        songKey,
        sourceTrack,
      })
    },

    async searchPlan(deps, work) {
      const album = await readMusicAlbum(deps, work.mediaKey)
      // [spec: music/get/songs/placeholder-artist]
      const [artist = null] = performingArtists([album.artist])
      const query = [artist, album.title].filter(Boolean).join(' ')
      const subject: ReleaseSubject = {
        ...albumNames(album),
        year: album.releaseYear,
        imdbId: null,
        tmdbId: null,
      }
      const others = otherNameQueries({
        title: album.title,
        creator: artist,
        titleNames: [
          ...(album.names ?? []),
          ...(album.aliases ?? []).map(({ name, ...alias }) => ({ value: name, ...alias })),
        ],
        creatorNames: album.artists
          .filter(({ name }) => !isPlaceholderArtist(name))
          .flatMap(({ names }) => names ?? []),
        order: 'creator-title',
      })
      const releaseGroup = musicBrainzId(album.externalIds, 'release-group')
      return {
        display: { title: album.title, year: album.releaseYear, imageUrl: album.coverArt.frontThumbnailUrl ?? null },
        target: { kind: 'music', musicUnit: 'album', subject },
        inputs: [
          ...[query, ...others].map((text) => ({
            query: text,
            ...(releaseGroup ? { musicbrainzReleaseGroupId: releaseGroup } : {}),
            ...(album.releaseYear ? { year: album.releaseYear } : {}),
            names: subject.titles,
            ...(text === query ? {} : { alternateName: true }),
            intent: {
              kind: 'album' as const,
              artist: text === query ? (artist ?? undefined) : undefined,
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

export function wantedRecording(songKey: string, recording: MusicRecordingDetails): WantedSong {
  return {
    songKey,
    albumKey: recording.album?.mediaKey ?? null,
    title: recording.title,
    artists: creditNames(performingCredits(recording.artists)),
    lengthMs: recording.durationMs,
    disambiguation: recording.disambiguation ?? null,
    recordingMbid: musicBrainzId(recording.externalIds, 'recording'),
  }
}

export function songSearchPlan(song: WantedSong): SearchPlan | null {
  if (!song.albumKey) return null
  // [spec: music/get/songs/compilation-placeholder-artist] [spec: music/get/songs/placeholder-artist]
  const artists = performingArtists(song.artists)
  const query = [artists[0], song.title].filter(Boolean).join(' ')
  return {
    display: { title: song.title, year: null, imageUrl: null },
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
        ...(song.recordingMbid ? { musicbrainzRecordingId: song.recordingMbid } : {}),
        names: writtenVariants([song.title]),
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
    creators: writtenVariants(performingArtists([album.artist, ...creditNames(performingCredits(album.artists))])),
  }
}
