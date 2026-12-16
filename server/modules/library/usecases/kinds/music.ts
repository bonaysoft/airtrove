import {
  DEFAULT_METADATA_RETRY_AFTER_SECONDS,
  MetadataIncompleteError,
  MetadataPendingError,
  ResourceUpstreamError,
} from '@server/kernel/errors'
import { creditNames, resolveMusicLanguage } from '@server/modules/metadata'
import { namesWantedPerformance } from '@shared/indexer-search'
import { airMetaIdOf, airMetaKey } from '@shared/media-key'
import { musicBrainzId } from '@shared/music-external-ids'
import type { MusicAlbumDetails, MusicExternalId, MusicRecordingDetails } from '@shared/types/metadata'
import { normalizeMatchName } from '@tftt/airfin-core'
import { alignAlbumTracks } from '../../domain/album-edition'
import { albumKey, albumTrackKey, artistKey, type ExternalId, PROVIDERS, songItemKey } from '../../domain/item-keys'
import { type AlbumTrack, audioFormat, isAudioFile, placeAudioFile, readAudioResolution } from '../../domain/music-file'
import { fileNameOf } from '../../domain/scan-path'
import type { CatalogNode, FilePlacement } from '../../ports'
import { unambiguousMatch } from '../named-scan-candidates'
import { scanCandidates } from '../scan-candidates'
import { identifySourceSong } from '../source-song-identity'
import { standaloneRecording } from '../standalone-recording'
import { readAlbumPath } from '../storage-layout'
import type { FileSource, LibraryKind, LibraryKindDeps, LibraryKindReads, ScanMemo } from './kind'

type Deps = LibraryKindDeps

const TICKS_PER_MS = 10_000

export interface CatalogAlbum {
  albumId: string
  idAliases: string[]
  externalIds: MusicExternalId[]
  title: string
  artist: string | null
  artistId: string | null
  artistExternalIds?: MusicExternalId[]
  releaseYear: string | null
  coverUrl: string | null
  genres: string[]
  tracks: AlbumTrack[]
  releaseMbid: string | null
  known: boolean
}

export interface MusicLibraryKind extends LibraryKind {
  album(deps: Deps, mediaKey: string, read?: MusicAlbumDetails & { degraded: boolean }): Promise<CatalogAlbum>
  describeAlbum(deps: Deps, album: CatalogAlbum): Promise<string>
  describeTrackOn(deps: Deps, albumKey: string, songKey: string): Promise<string | null>
  recording(deps: Deps, songKey: string): Promise<MusicRecordingDetails>
}

export function isAlbumKey(mediaKey: string): boolean {
  return airMetaIdOf(mediaKey, 'album') !== null
}

export function completeAlbumCover(album: MusicAlbumDetails & { degraded: boolean }): string | null | undefined {
  if (album.degraded) return undefined
  return album.coverArt.frontUrl ?? album.coverArt.frontThumbnailUrl
}

export function createMusicLibraryKind(
  reads: Pick<LibraryKindReads, 'musicAlbum' | 'musicRecording'>,
): MusicLibraryKind {
  const albumOf = (deps: Deps, mediaKey: string, read?: MusicAlbumDetails & { degraded: boolean }) =>
    readAlbum(deps, reads, mediaKey, read)
  const filingDetails = async (deps: Deps, key: string, memo?: ScanMemo) => {
    if (!memo) return reads.musicAlbum(deps, key)
    memo.albums ??= new Map()
    const cached = memo.albums.get(key)
    if (cached) return cached
    const details = reads.musicAlbum(deps, key)
    memo.albums.set(key, details)
    return details
  }
  const songItem = async (deps: Deps, songKey: string, read?: MusicRecordingDetails): Promise<string> => {
    const song = read ?? (await reads.musicRecording(deps, songKey))
    return describeSong(deps, song, (key) => albumOf(deps, key))
  }

  return {
    id: 'music',

    owns({ mediaKey, category }) {
      return isAlbumKey(mediaKey) || category === 'media:music'
    },

    async locate(deps, source) {
      if (source.from === 'match') {
        if (source.match.kind !== 'album' || !isAlbumKey(source.match.mediaKey)) return null
        if (!isAudioFile(source.path, null)) return null
        const details = await filingDetails(deps, source.match.mediaKey, source.memo)
        const album = await albumOf(deps, source.match.mediaKey, details)
        return placeTrack(album, source.path, null, {
          allowNumber: !source.sibling,
          artists: [album.artist ?? '', ...creditNames(details.artists)],
        })
      }
      if (source.from === 'scan') {
        if (source.collectionType !== 'music' || !isAudioFile(source.path, null)) return null
        const candidate = await identifyScannedAlbum(deps, source)
        if (!candidate) return standaloneRecording(deps, source)
        const key = airMetaKey('album', candidate.albumId)
        const details = await filingDetails(deps, key, source.memo)
        const album = await albumOf(deps, key, details)
        return (
          placeTrack(album, source.path, null, {
            artists: [
              ...creditNames(candidate.artists),
              ...creditNames(details.artists),
              candidate.artist ?? '',
              album.artist ?? '',
            ],
          }) ?? standaloneRecording(deps, source)
        )
      }
      const { file } = source
      if (
        !this.owns(file) ||
        !isAudioFile(file.fileName, file.contentType) ||
        fileNameOf(file.objectKey) !== file.fileName
      )
        return null
      const target = await musicFileTarget(deps, file.mediaKey)
      if (!target) return null
      const details = await filingDetails(deps, target.albumKey)
      const album = await albumOf(deps, target.albumKey, details)
      if (target.songKey) {
        const track = album.tracks.find((entry) => entry.songKey === target.songKey)
        if (!track) throw new MetadataPendingError(DEFAULT_METADATA_RETRY_AFTER_SECONDS)
        const resolution = readAudioResolution(audioFormat(file.fileName), file.releaseTitle, file.objectKey)
        return {
          collection: 'music',
          ...albumPlacement(album, track),
          mediaInfo: {
            ...(resolution.bitDepth !== null ? { bitDepth: resolution.bitDepth } : {}),
            ...(resolution.sampleRateHz !== null ? { sampleRate: resolution.sampleRateHz } : {}),
          },
        }
      }
      const artists = [details.artist ?? '', ...creditNames(details.artists)]
      const guess = readAlbumPath(file.objectKey, '')
      const titles = [
        details.title,
        ...(details.names ?? []).map(({ value }) => value),
        ...(details.aliases ?? []).map(({ name }) => name),
      ]
      if (
        !titles.some((title) => normalizeMatchName(title) === normalizeMatchName(guess.title)) ||
        !guess.creator ||
        !artists.some((artist) => normalizeMatchName(artist) === normalizeMatchName(guess.creator!))
      )
        return null
      return placeTrack(album, file.objectKey, file.releaseTitle, { artists })
    },

    itemKey(mediaKey) {
      const album = airMetaIdOf(mediaKey, 'album')
      if (album) return albumKey(album)
      const song = airMetaIdOf(mediaKey, 'song')
      if (song) return songItemKey(song)
      const artist = airMetaIdOf(mediaKey, 'artist')
      return artist ? artistKey(artist) : null
    },

    async itemOf(deps, mediaKey, options) {
      const song = airMetaIdOf(mediaKey, 'song')
      if (!song && !isAlbumKey(mediaKey)) throw new Error(`Not an album or song key: ${mediaKey}`)
      const itemKey = this.itemKey(mediaKey)
      const known = itemKey && !options?.read?.song ? await deps.libraryCatalog.find(itemKey) : null
      if (known) return known
      if (song) return songItem(deps, mediaKey, options?.read?.song)
      return this.describeAlbum(deps, await albumOf(deps, mediaKey))
    },

    async refresh(deps, item) {
      if (item.key.type === 'MusicArtist') {
        const language = await resolveMusicLanguage(deps)
        const { photoUrl, degraded } = await deps.musicDetail.artist(item.key.externalId, language)
        if (!photoUrl && degraded) throw new MetadataIncompleteError('The artist portrait is temporarily unavailable.')
        await deps.libraryCatalog.refreshCard(item.key, photoUrl ? { details: { posterPath: photoUrl } } : {})
        return
      }
      const details = await reads.musicAlbum(deps, item.mediaKey)
      if (details.degraded) throw new MetadataIncompleteError('Complete album details are unavailable.')
      const album = await albumOf(deps, item.mediaKey, details)
      await alignAlbum(deps, item.mediaKey, album)
      await deps.libraryCatalog.refreshCard(item.key, album.coverUrl ? { details: { posterPath: album.coverUrl } } : {})
    },

    album: albumOf,

    async describeAlbum(deps, album) {
      const [first] = album.tracks
      const placement = first ? albumPlacement(album, first) : { items: albumNodes(album) }
      const ids = await deps.libraryCatalog.describe({ collection: 'music', ...placement })
      return ids[albumNodes(album).length - 1] as string
    },

    async describeTrackOn(deps, albumKey, songKey) {
      const album = await albumOf(deps, albumKey)
      const track = album.tracks.find((candidate) => candidate.songKey === songKey)
      if (!track) return null
      return (await deps.libraryCatalog.describe({ collection: 'music', ...albumPlacement(album, track) })).at(
        -1,
      ) as string
    },

    recording(deps, songKey) {
      return reads.musicRecording(deps, songKey)
    },
  }
}

function placeTrack(
  album: CatalogAlbum,
  path: string,
  releaseTitle: string | null,
  evidence: Parameters<typeof placeAudioFile>[2],
): FilePlacement | null {
  const placed = placeAudioFile(path, album.tracks, evidence)
  if (!placed) return null
  const names = [album.title, placed.title]
  if (!namesWantedPerformance(releaseTitle ?? '', names) || !namesWantedPerformance(fileNameOf(path), names))
    return null
  const resolution = readAudioResolution(placed.format, releaseTitle, path)
  return {
    collection: 'music',
    ...albumPlacement(album, placed),
    mediaInfo: {
      ...(resolution.bitDepth !== null ? { bitDepth: resolution.bitDepth } : {}),
      ...(resolution.sampleRateHz !== null ? { sampleRate: resolution.sampleRateHz } : {}),
    },
  }
}

async function alignAlbum(deps: Deps, mediaKey: string, album: CatalogAlbum): Promise<void> {
  const held = await deps.musicLibraryRepo.albumTrackItems(mediaKey)
  if (!held) return
  const { items, missing } = alignAlbumTracks(held.items, album.tracks)
  await deps.musicLibraryRepo.alignAlbumTracks(held.albumItemId, album.albumId, items)
  const [first, ...rest] = missing
  if (!first) return
  await deps.libraryCatalog.describe({
    collection: 'music',
    items: [...albumNodes(album), trackNode(album, first)],
    siblings: rest.map((track) => trackNode(album, track)),
  })
}

async function identifyScannedAlbum(deps: Deps, source: Extract<FileSource, { from: 'scan' }>) {
  const guess = deps.scannedFiles.read('music', source.path, source.root, source.directories)
  if (!guess) return null
  const found = await scanCandidates(deps, { collectionType: 'music', path: source.path, guess }, source.memo)
  const best = unambiguousMatch(guess, found)
  return best?.kind === 'album' ? best.album : null
}

async function describeSong(
  deps: Deps,
  song: MusicRecordingDetails,
  albumOf: (mediaKey: string) => Promise<CatalogAlbum>,
): Promise<string> {
  const songKey = song.mediaKey
  const id = airMetaIdOf(songKey, 'song') as string
  const recording = musicBrainzId(song.externalIds, 'recording')
  if (!song.album) {
    const ids = await deps.libraryCatalog.describe({
      collection: 'music',
      items: [
        {
          key: songItemKey(id),
          externalIds: recording ? [{ provider: PROVIDERS.musicbrainzRecording, externalId: recording }] : [],
          aliases: song.idAliases.map((alias) => songItemKey(alias) as ExternalId),
          card: {
            title: song.title,
            ...(song.durationMs !== null ? { runtimeTicks: song.durationMs * TICKS_PER_MS } : {}),
            details: { creators: song.artists.map((artist) => artist.name) },
          },
        },
      ],
    })
    return ids.at(-1) as string
  }
  const album = await albumOf(song.album.mediaKey)
  const listed = album.tracks.find((track) => track.songKey === songKey)
  const placed = listed ?? {
    discNumber: 1,
    trackNumber: null,
    title: song.title,
    songKey,
    externalIds: song.externalIds,
    durationMs: song.durationMs,
  }
  const ids = await deps.libraryCatalog.describe({ collection: 'music', ...albumPlacement(album, placed) })
  return ids.at(-1) as string
}

function albumPlacement(
  album: CatalogAlbum,
  placed: Pick<AlbumTrack, 'discNumber' | 'title' | 'songKey' | 'externalIds' | 'durationMs'> & {
    trackNumber: number | null
  },
): Pick<FilePlacement, 'items' | 'siblings'> {
  const items: CatalogNode[] = [...albumNodes(album), trackNode(album, placed)]
  const siblings = album.known
    ? []
    : album.tracks
        .filter((track) => track.discNumber !== placed.discNumber || track.trackNumber !== placed.trackNumber)
        .map((track) => trackNode(album, track))
  return { items, siblings }
}

function albumNodes(album: CatalogAlbum): CatalogNode[] {
  const group = musicBrainzId(album.externalIds, 'release-group')
  const artist = musicBrainzId(album.artistExternalIds, 'artist')
  const externalIds: ExternalId[] = [
    ...(group ? [{ provider: PROVIDERS.musicbrainzReleaseGroup, externalId: group }] : []),
    ...(album.releaseMbid ? [{ provider: PROVIDERS.musicbrainzRelease, externalId: album.releaseMbid }] : []),
  ]
  const albumNode: CatalogNode = {
    key: albumKey(album.albumId),
    ...(externalIds.length ? { externalIds } : {}),
    ...(album.idAliases.length ? { aliases: album.idAliases.map((alias) => albumKey(alias) as ExternalId) } : {}),
    ...(album.known
      ? {}
      : {
          card: {
            title: album.title,
            ...(Number(album.releaseYear) > 0 ? { year: Number(album.releaseYear) } : {}),
            details: {
              genres: album.genres,
              ...(album.artist ? { creators: [album.artist] } : {}),
              ...(album.coverUrl ? { posterPath: album.coverUrl } : {}),
            },
          },
        }),
  }
  return [
    ...(album.artistId
      ? [
          {
            key: artistKey(album.artistId),
            ...(artist ? { externalIds: [{ provider: PROVIDERS.musicbrainzArtist, externalId: artist }] } : {}),
            card: { title: album.artist ?? album.artistId },
          },
        ]
      : []),
    albumNode,
  ]
}

function trackNode(
  album: CatalogAlbum,
  track: Pick<AlbumTrack, 'discNumber' | 'title' | 'songKey' | 'externalIds' | 'durationMs'> & {
    trackNumber: number | null
  },
): CatalogNode {
  const recording = musicBrainzId(track.externalIds, 'recording')
  const song = track.songKey ? airMetaIdOf(track.songKey, 'song') : null
  const externalIds: ExternalId[] = [
    ...(song ? [{ provider: PROVIDERS.airmetaSong, externalId: song }] : []),
    ...(recording ? [{ provider: PROVIDERS.musicbrainzRecording, externalId: recording }] : []),
  ]
  return {
    key: albumTrackKey(album.albumId, track.discNumber, track.trackNumber ?? track.title),
    ...(track.trackNumber !== null ? { indexNumber: track.trackNumber } : {}),
    parentIndexNumber: track.discNumber,
    externalIds,
    card: {
      title: track.title,
      ...(track.durationMs !== null ? { runtimeTicks: track.durationMs * TICKS_PER_MS } : {}),
      details: album.artist ? { creators: [album.artist] } : {},
    },
  }
}

async function musicFileTarget(deps: Deps, mediaKey: string): Promise<{ albumKey: string; songKey?: string } | null> {
  if (isAlbumKey(mediaKey)) return { albumKey: mediaKey }
  const track = await deps.songsRepo.findByMediaKey(mediaKey)
  return track ? identifySourceSong(deps, track) : null
}

async function readAlbum(
  deps: Deps,
  reads: Pick<LibraryKindReads, 'musicAlbum'>,
  mediaKey: string,
  read?: MusicAlbumDetails & { degraded: boolean },
): Promise<CatalogAlbum> {
  const albumId = airMetaIdOf(mediaKey, 'album')
  const record = await deps.musicLibraryRepo.findAlbum(mediaKey)
  const known: CatalogAlbum | null = record
    ? {
        albumId: airMetaIdOf(record.albumKey, 'album') ?? '',
        idAliases: [],
        externalIds: [],
        title: record.title,
        artist: record.artist,
        artistId: record.artistKey ? airMetaIdOf(record.artistKey, 'artist') : null,
        releaseYear: record.releaseYear,
        coverUrl: record.coverUrl,
        genres: record.genres,
        tracks: record.tracks,
        releaseMbid: null,
        known: true,
      }
    : null
  if (!read && known && known.tracks.length > 0) return known
  const details = read ?? (await reads.musicAlbum(deps, mediaKey))
  if (albumId && albumId !== details.albumId && !details.idAliases.includes(albumId))
    throw new ResourceUpstreamError('Album details refer to a different album.')
  if (details.degraded && details.media.every((medium) => medium.tracks.length === 0))
    throw new MetadataIncompleteError('Complete album details are unavailable.')
  const group = musicBrainzId(details.externalIds, 'release-group')
  if (!details.preferredRelease && group) {
    if (!read && known) return known
    throw new ResourceUpstreamError('Complete album details are unavailable.')
  }
  const artist = details.artists.find((artist) => artist.id)
  return {
    albumId: details.albumId,
    idAliases: details.idAliases,
    externalIds: details.externalIds,
    title: details.title,
    artist: details.artist,
    artistId: artist?.id ?? null,
    artistExternalIds: artist?.externalIds,
    releaseYear: details.releaseYear,
    coverUrl: completeAlbumCover(details) ?? null,
    genres: details.genres ?? [],
    tracks: details.media.flatMap((medium) =>
      medium.tracks.map(
        (track): AlbumTrack => ({
          discNumber: medium.position,
          trackNumber: track.position,
          title: track.title,
          names: track.names?.map(({ value }) => value),
          artists: track.artists?.map(({ name }) => name),
          songKey: track.songKey,
          externalIds: track.externalIds,
          durationMs: track.lengthMs,
        }),
      ),
    ),
    releaseMbid: details.releaseMbid,
    known: Boolean(known?.tracks.length),
  }
}
