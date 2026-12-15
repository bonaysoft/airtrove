import { buildMusicBrainzMediaKey as key, parseMusicBrainzMediaKey } from '@shared/media-key'
import type { MusicMedium, MusicReleaseSummary } from '@shared/types/metadata'
import { z } from 'zod'
import { type MusicDetailProvider, type MusicProvider, MusicProviderError } from '../ports'
import { catalogNames, musicAliases, musicBrainzAliases, readsAirMeta } from './airmeta-names'
import type { components } from './airmeta-openapi'
import { AIRMETA_ORIGIN, throwIfMetadataBusy } from './metadata-cloud'

const str = z.string().nullable()
const num = z.number().nullable()
const credit = z.object({ mbid: str, name: z.string(), names: catalogNames, joinPhrase: z.string() })
const edition = z.object({
  mbid: z.string(),
  title: z.string(),
  date: str,
  country: str,
  status: str,
  trackCount: num.optional(),
})
const release = edition.extend({ barcode: str, formats: z.array(z.string()) })
const images = z.object({ imageUrl: str, thumbnailUrl: str })
const detail = images.extend({
  requestedId: z.string(),
  degraded: z.boolean(),
  fallbackImageUrl: str,
  coverSource: z.enum(['deezer', 'caa']).nullable().optional(),
})
const album = readsAirMeta<components['schemas']['Album']>()(
  detail.extend({
    releaseGroup: z.string(),
    title: z.string(),
    names: catalogNames,
    aliases: musicBrainzAliases,
    disambiguation: str,
    artist: z.string(),
    artists: z.array(credit),
    firstReleaseDate: str,
    primaryType: str,
    secondaryTypes: z.array(z.string()),
    genres: z.array(z.string()),
    preferredRelease: release.nullable(),
    editions: z.array(edition),
    backImageUrl: str,
    discs: z.array(z.object({ discNumber: num, title: str, format: str })),
    tracks: z.array(
      z.object({
        position: num,
        discNumber: num,
        title: z.string(),
        names: catalogNames,
        artists: z.array(credit).optional(),
        recording: z.string(),
        length: num,
        number: str.optional(),
        isrcs: z.array(z.string()).optional(),
      }),
    ),
  }),
)
const recording = detail.extend({
  recording: z.string(),
  title: z.string(),
  artists: z.array(credit),
  length: num,
  isrcs: z.array(z.string()),
  disambiguation: str.optional(),
  editions: z.array(z.object({ mbid: z.string(), title: z.string() })).optional(),
  album: z.object({ releaseGroup: z.string(), title: z.string(), year: num, primaryType: str.optional() }).nullable(),
})
const related = z.object({ mbid: z.string(), name: z.string(), beginYear: num, endYear: num, ended: z.boolean() })
const artist = images.extend({
  mbid: z.string(),
  requestedId: z.string(),
  degraded: z.boolean(),
  name: z.string(),
  type: str,
  country: str,
  disambiguation: str,
  beginYear: num,
  endYear: num,
  genres: z.array(z.string()),
  backgroundUrl: str,
  imageSource: z.enum(['deezer', 'fanart']).nullable(),
  biography: z.object({ summary: z.string(), url: z.string(), language: z.string() }).nullable(),
  links: z.object({ deezerId: str, wikidataId: str }),
  members: z.array(related),
  groups: z.array(related),
  listens: z.object({ listenCount: z.number(), listenerCount: num }).nullable(),
})
const similar = z.object({
  requestedId: z.string(),
  items: z.array(images.extend({ deezerId: z.string(), name: z.string(), mbid: str })).max(20),
})

const topTracks = z.object({
  requestedId: z.string(),
  items: z
    .array(
      images.extend({
        recording: z.string(),
        title: z.string(),
        artist: z.string(),
        length: num,
        listenCount: z.number(),
        release: z.object({ mbid: z.string(), title: z.string() }).nullable(),
      }),
    )
    .max(50),
})

const editionPage = z.object({
  requestedId: z.string(),
  items: z.array(release),
  pagination: z.object({ page: z.number(), total: z.number(), totalPages: z.number() }),
})
const matchAnswer = z.object({
  musicbrainz: z.object({ recording: z.uuid(), releaseGroup: z.uuid() }).nullable(),
})

function asEdition(
  item: z.infer<typeof edition> & { barcode?: string | null; formats?: string[] },
): MusicReleaseSummary {
  return { ...item, mediaKey: key('release', item.mbid), barcode: item.barcode ?? null, formats: item.formats ?? [] }
}

function cover(value: z.infer<typeof detail>, backUrl: string | null = null) {
  const image = value.imageUrl
  const thumbnail = value.thumbnailUrl
  return {
    frontUrl: image ?? value.fallbackImageUrl,
    frontThumbnailUrl: thumbnail ?? image ?? value.fallbackImageUrl,
    backUrl,
    backThumbnailUrl: null,
  }
}

export function createAirMetaMusicDetail(
  origin = AIRMETA_ORIGIN,
  fetchImpl: typeof fetch = fetch,
): MusicDetailProvider & Pick<MusicProvider, 'editions' | 'match'> {
  async function read<T>(path: string, schema: z.ZodType<T>, mbid?: string): Promise<T> {
    const url = new URL(path, origin)
    const response = await fetchImpl(url, {
      headers: { Accept: 'application/json' },
      signal: AbortSignal.timeout(15_000),
    }).catch(() => {
      throw new MusicProviderError('AirMeta music unavailable', 502, 'MUSIC_DETAIL_FAILED')
    })
    await throwIfMetadataBusy(response, url, origin)
    if (!response.ok) {
      await response.body?.cancel()
      throw new MusicProviderError(
        'Music detail could not be read',
        response.status === 404 ? 404 : 502,
        'MUSIC_DETAIL_FAILED',
      )
    }
    const parsed = schema.safeParse(await response.json().catch(() => null))
    if (!parsed.success || (mbid && (parsed.data as { requestedId?: string }).requestedId !== mbid.toLowerCase())) {
      throw new MusicProviderError('Invalid music detail response', 502, 'MUSIC_DETAIL_FAILED')
    }
    return parsed.data
  }
  return {
    async editions(mediaKey, page, pageSize) {
      const albumKey = parseMusicBrainzMediaKey(mediaKey)
      if (albumKey?.resourceType !== 'release-group')
        throw new MusicProviderError('Invalid album identifier', 400, 'MUSIC_DETAIL_FAILED')
      const query = new URLSearchParams({ page: String(page), pageSize: String(pageSize) })
      const value = await read(
        `/api/music/albums/${encodeURIComponent(albumKey.mbid)}/editions?${query}`,
        editionPage,
        albumKey.mbid,
      )
      return {
        results: value.items.map(asEdition),
        page: value.pagination.page,
        totalPages: value.pagination.totalPages,
        totalResults: value.pagination.total,
      }
    },
    async match(input) {
      const query = new URLSearchParams({ title: input.title })
      if (input.artist) query.set('artist', input.artist)
      if (input.album) query.set('album', input.album)
      if (input.durationMs !== null) query.set('durationMs', String(input.durationMs))
      const { musicbrainz } = await read(`/api/lookup/recording-matches?${query}`, matchAnswer)
      return musicbrainz
    },
    async album(mbid, resourceType = 'release-group') {
      const collection = resourceType === 'release' ? 'releases' : 'albums'
      const value = await read(`/api/music/${collection}/${encodeURIComponent(mbid)}`, album, mbid)
      const id = resourceType === 'release' ? (value.preferredRelease?.mbid ?? value.requestedId) : value.releaseGroup
      const mediaKey = key(resourceType, id)
      const preferred = value.preferredRelease
      const mediaByDisc = new Map<number, MusicMedium>()
      for (const disc of value.discs) {
        const position = disc.discNumber ?? mediaByDisc.size + 1
        mediaByDisc.set(position, { position, title: disc.title, format: disc.format, trackCount: 0, tracks: [] })
      }
      for (const track of value.tracks) {
        const position = track.discNumber ?? 1
        const disc = mediaByDisc.get(position) ?? { position, title: null, format: null, trackCount: 0, tracks: [] }
        disc.tracks.push({
          position: track.position ?? disc.tracks.length + 1,
          number: track.number ?? null,
          title: track.title,
          names: track.names,
          artists: track.artists?.map(({ mbid: id, ...artist }) => ({ id, ...artist })),
          lengthMs: track.length,
          recordingMbid: track.recording,
          recordingMediaKey: key('recording', track.recording),
          isrcs: track.isrcs ?? [],
        })
        disc.trackCount += 1
        mediaByDisc.set(position, disc)
      }
      return {
        degraded: value.degraded,
        mediaKey,
        detailMediaKey: mediaKey,
        provider: 'musicbrainz',
        resourceType,
        mbid: id,
        releaseGroupMbid: value.releaseGroup,
        title: value.title,
        names: value.names,
        artist: value.artist,
        artists: value.artists.map(({ mbid: id, ...artist }) => ({ id, ...artist })),
        firstReleaseDate: value.firstReleaseDate,
        releaseYear: value.firstReleaseDate?.slice(0, 4) ?? null,
        releaseDate: preferred?.date ?? null,
        country: preferred?.country ?? null,
        primaryType: value.primaryType,
        secondaryTypes: value.secondaryTypes,
        disambiguation: value.disambiguation,
        coverArt: cover(value, value.backImageUrl),
        releaseMbid: preferred?.mbid ?? null,
        preferredRelease: preferred && asEdition(preferred),
        releases: value.editions.map(asEdition),
        barcode: preferred?.barcode ?? null,
        aliases: musicAliases(value.aliases),
        formats: preferred?.formats ?? [],
        media: [...mediaByDisc.values()],
        genres: value.genres,
      }
    },
    async recording(mbid) {
      const value = await read(`/api/music/recordings/${encodeURIComponent(mbid)}`, recording, mbid)
      const album = value.album
      return {
        mediaKey: key('recording', value.recording),
        title: value.title,
        artists: value.artists.map(({ mbid: id, ...artist }) => ({ id, ...artist })),
        durationMs: value.length,
        isrcs: value.isrcs,
        disambiguation: value.disambiguation ?? null,
        albumEditions: (value.editions ?? []).map(({ mbid, title }) => ({ mediaKey: key('release', mbid), title })),
        album: album && {
          mediaKey: key('release-group', album.releaseGroup),
          releaseGroupMbid: album.releaseGroup,
          title: album.title,
          releaseYear: album.year == null ? null : String(album.year),
          primaryType: album.primaryType ?? null,
          coverArt: cover(value),
        },
      }
    },
    async artist(mbid, language) {
      const value = await read(
        `/api/music/artists/${encodeURIComponent(mbid)}?lang=${encodeURIComponent(language)}`,
        artist,
        mbid,
      )
      const { links, imageUrl, beginYear, endYear, members, groups, ...facts } = value
      const link = (item: z.infer<typeof related>) => ({ ...item, mediaKey: `musicbrainz:artist:${item.mbid}` })
      return {
        ...facts,
        members: members.map(link),
        groups: groups.map(link),
        sourceLinks: links,
        mediaKey: `musicbrainz:artist:${value.mbid}`,
        photoUrl: imageUrl ?? value.thumbnailUrl,
        beginYear: beginYear == null ? null : String(beginYear),
        endYear: endYear == null ? null : String(endYear),
      }
    },
    async similar(mbid) {
      return (await read(`/api/music/artists/${encodeURIComponent(mbid)}/similar-artists`, similar, mbid)).items
    },
    async topTracks(mbid) {
      const value = await read(`/api/music/artists/${encodeURIComponent(mbid)}/recordings`, topTracks, mbid)
      return value.items.map((item) => ({
        mediaKey: key('recording', item.recording),
        title: item.title,
        artist: item.artist,
        durationMs: item.length,
        listenCount: item.listenCount,
        albumTitle: item.release?.title ?? null,
        coverUrl: item.imageUrl,
        thumbnailUrl: item.thumbnailUrl ?? item.imageUrl,
      }))
    },
  }
}
