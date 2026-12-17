import { airMetaIdOf, airMetaKey, editionKey } from '@shared/media-key'
import { withMusicBrainzId } from '@shared/music-external-ids'
import type { MusicMedium, MusicReleaseSummary } from '@shared/types/metadata'
import { z } from 'zod'
import { type MusicDetailProvider, type MusicProvider, MusicProviderError } from '../ports'
import { musicArtworkCatalogs, readAirMetaAnswer } from './airmeta-covers'
import { answersAddress, catalogNames, musicAliases, musicBrainzAliases, readsAirMeta } from './airmeta-names'
import type { components } from './airmeta-openapi'
import { AIRMETA_ORIGIN, airmetaProblem, throwIfMetadataBusy } from './metadata-cloud'

const str = z.string().nullable()
const num = z.number().nullable()
const credit = z.object({
  airmetaId: str,
  mbid: str.optional(),
  name: z.string(),
  names: catalogNames,
  joinPhrase: z.string(),
})
const identity = z.object({
  id: z.string(),
  aliases: z.array(z.string()),
  externalIds: z.array(z.object({ source: z.string(), type: z.string(), id: z.string() })).optional(),
})

function artistCredit({ airmetaId, mbid, ...artist }: z.infer<typeof credit>) {
  return { id: airmetaId, externalIds: withMusicBrainzId('artist', mbid), ...artist }
}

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
  airmetaId: z.string(),
  identity,
  requestedId: z.string(),
  degraded: z.boolean(),
  fallbackImageUrl: str,
  coverSource: z
    .enum(['deezer', 'caa', ...musicArtworkCatalogs])
    .nullable()
    .optional(),
})
const album = readsAirMeta<components['schemas']['Album']>()(
  detail.extend({
    releaseGroup: str,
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
        recording: str,
        airmetaId: str,
        length: num,
        number: str.optional(),
        isrcs: z.array(z.string()).optional(),
      }),
    ),
  }),
)
const recording = detail.extend({
  recording: str,
  title: z.string(),
  artists: z.array(credit),
  length: num,
  isrcs: z.array(z.string()),
  disambiguation: str.optional(),
  editions: z.array(z.object({ mbid: z.string(), title: z.string() })).optional(),
  album: z.object({ airmetaId: str, title: z.string(), year: num, primaryType: str.optional() }).nullable(),
})
const related = z.object({ airmetaId: str, name: z.string(), beginYear: num, endYear: num, ended: z.boolean() })
const artist = images.extend({
  airmetaId: z.string(),
  identity,
  mbid: str,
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
  imageSource: z.enum(['deezer', 'fanart', ...musicArtworkCatalogs]).nullable(),
  biography: z.object({ summary: z.string(), url: z.string(), language: z.string() }).nullable(),
  links: z.object({ deezerId: str, wikidataId: str }),
  members: z.array(related),
  groups: z.array(related),
  listens: z.object({ listenCount: z.number(), listenerCount: num }).nullable(),
})
const similar = z.object({
  requestedId: z.string(),
  items: z.array(images.extend({ deezerId: z.string(), name: z.string(), airmetaId: str })).max(20),
})

const topTracks = z.object({
  requestedId: z.string(),
  items: z
    .array(
      images.extend({
        airmetaId: str,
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
  airmeta: z.object({ song: str, album: str }).nullable(),
})

function asEdition(
  item: z.infer<typeof edition> & { barcode?: string | null; formats?: string[] },
): MusicReleaseSummary {
  return { ...item, mediaKey: editionKey(item.mbid), barcode: item.barcode ?? null, formats: item.formats ?? [] }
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
  async function read<T>(path: string, schema: z.ZodType<T>, id?: string): Promise<T> {
    const url = new URL(path, origin)
    const response = await fetchImpl(url, {
      headers: { Accept: 'application/json' },
      signal: AbortSignal.timeout(15_000),
    }).catch(() => {
      throw new MusicProviderError('AirMeta music unavailable', 502, 'MUSIC_DETAIL_FAILED')
    })
    await throwIfMetadataBusy(response, url, origin)
    if (!response.ok) {
      const problem = await airmetaProblem(response)
      await response.body?.cancel()
      throw new MusicProviderError(
        problem.detail ?? 'Music detail could not be read',
        response.status === 404 ? 404 : 502,
        problem.code ?? 'MUSIC_DETAIL_FAILED',
      )
    }
    const body = await readAirMetaAnswer(response, url).catch(() => null)
    const parsed = schema.safeParse(body)
    if (!parsed.success || (id && !answersAddress(body, id))) {
      throw new MusicProviderError('Invalid music detail response', 502, 'MUSIC_DETAIL_FAILED')
    }
    return parsed.data
  }
  return {
    async editions(mediaKey, page, pageSize) {
      const albumId = airMetaIdOf(mediaKey, 'album')
      if (!albumId) throw new MusicProviderError('Invalid album identifier', 400, 'MUSIC_DETAIL_FAILED')
      const query = new URLSearchParams({ page: String(page), pageSize: String(pageSize) })
      const value = await read(
        `/api/music/albums/${encodeURIComponent(albumId)}/editions?${query}`,
        editionPage,
        albumId,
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
      const { airmeta } = await read(`/api/lookup/recording-matches?${query}`, matchAnswer)
      return airmeta?.song && airmeta.album ? { song: airmeta.song, album: airmeta.album } : null
    },
    async album(id, edition = false) {
      const collection = edition ? 'releases' : 'albums'
      const value = await read(`/api/music/${collection}/${encodeURIComponent(id)}`, album, id)
      const mediaKey = edition
        ? editionKey(value.preferredRelease?.mbid ?? value.requestedId)
        : airMetaKey('album', value.airmetaId)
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
          artists: track.artists?.map(artistCredit),
          lengthMs: track.length,
          externalIds: withMusicBrainzId('recording', track.recording),
          songKey: track.airmetaId ? airMetaKey('song', track.airmetaId) : null,
          isrcs: track.isrcs ?? [],
        })
        disc.trackCount += 1
        mediaByDisc.set(position, disc)
      }
      return {
        degraded: value.degraded,
        mediaKey,
        detailMediaKey: mediaKey,
        albumId: value.airmetaId,
        idAliases: value.identity.aliases,
        externalIds: withMusicBrainzId('release-group', value.releaseGroup, value.identity.externalIds),
        title: value.title,
        names: value.names,
        artist: value.artist,
        artists: value.artists.map(artistCredit),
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
    async recording(id) {
      const value = await read(`/api/music/recordings/${encodeURIComponent(id)}`, recording, id)
      const album = value.album?.airmetaId ? { ...value.album, airmetaId: value.album.airmetaId } : null
      return {
        mediaKey: airMetaKey('song', value.airmetaId),
        idAliases: value.identity.aliases,
        externalIds: withMusicBrainzId('recording', value.recording, value.identity.externalIds),
        title: value.title,
        artists: value.artists.map(artistCredit),
        durationMs: value.length,
        isrcs: value.isrcs,
        disambiguation: value.disambiguation ?? null,
        albumEditions: (value.editions ?? []).map(({ mbid, title }) => ({ mediaKey: editionKey(mbid), title })),
        album: album && {
          mediaKey: airMetaKey('album', album.airmetaId),
          albumId: album.airmetaId,
          title: album.title,
          releaseYear: album.year == null ? null : String(album.year),
          primaryType: album.primaryType ?? null,
          coverArt: cover(value),
        },
      }
    },
    async artist(id, language) {
      const value = await read(
        `/api/music/artists/${encodeURIComponent(id)}?lang=${encodeURIComponent(language)}`,
        artist,
        id,
      )
      const { links, imageUrl, beginYear, endYear, members, groups, airmetaId, identity, mbid, ...facts } = value
      const link = (items: z.infer<typeof related>[]) =>
        items.flatMap(({ airmetaId, ...item }) =>
          airmetaId ? [{ ...item, id: airmetaId, mediaKey: airMetaKey('artist', airmetaId) }] : [],
        )
      return {
        ...facts,
        id: airmetaId,
        idAliases: identity.aliases,
        externalIds: withMusicBrainzId('artist', mbid, identity.externalIds),
        members: link(members),
        groups: link(groups),
        sourceLinks: links,
        mediaKey: airMetaKey('artist', airmetaId),
        photoUrl: imageUrl ?? value.thumbnailUrl,
        beginYear: beginYear == null ? null : String(beginYear),
        endYear: endYear == null ? null : String(endYear),
      }
    },
    async similar(id) {
      const { items } = await read(`/api/music/artists/${encodeURIComponent(id)}/similar-artists`, similar, id)
      return items.map(({ airmetaId, ...item }) => ({ ...item, id: airmetaId }))
    },
    async topTracks(id) {
      const value = await read(`/api/music/artists/${encodeURIComponent(id)}/recordings`, topTracks, id)
      return value.items
        .flatMap((item) => (item.airmetaId ? [item] : []))
        .map((item) => ({
          mediaKey: airMetaKey('song', item.airmetaId as string),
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
