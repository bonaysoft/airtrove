import type { SongAvailability, SongAvailabilityRepo } from '@server/modules/acquisition'
import type {
  BookPlace,
  CatalogKey,
  FilePlacement,
  LibraryCatalog,
  SongInput,
  SongRecord,
  SongsRepo,
} from '@server/modules/library'
import type {
  CoverCollage,
  ItemMark,
  ListedSongsRepo,
  MarkedWork,
  MemberStateRepo,
  PlaylistsRepo,
  PlayStateRepo,
} from '@server/modules/shelf'
import { parseMediaKey } from '@shared/media-key'

type Platform = { provider: string; externalId: string }
type StoredSong = Omit<SongRecord, 'held' | 'identity' | 'source' | 'mediaKey'> &
  Platform & {
    held: boolean
    aliases: Platform[]
    match: { songKey: string | null; albumKey: string | null } | null
  }
type SongSeed = Partial<Omit<SongRecord, 'source' | 'mediaKey'>> & Platform & { mediaKey?: string }

const platformKey = ({ provider, externalId }: Platform) => `${provider}:track:${externalId}`

export function memorySongs(seed: SongSeed[] = []) {
  const songs = new Map<string, StoredSong>()
  let next = 1
  const add = (input: SongSeed) => {
    const id = input.id ?? `song-${next++}`
    const stored: StoredSong = {
      id,
      provider: input.provider,
      externalId: input.externalId,
      aliases: [],
      title: input.title ?? input.externalId,
      artists: input.artists ?? [],
      album: input.album ?? null,
      coverUrl: input.coverUrl ?? null,
      durationMs: input.durationMs ?? null,
      held: input.held ?? false,
      match:
        input.identity && input.identity.status !== 'pending'
          ? { songKey: input.identity.songKey, albumKey: input.identity.albumKey }
          : null,
    }
    songs.set(id, stored)
    return stored
  }
  for (const song of seed) add(song)
  const toRecord = (song: StoredSong, via?: Platform): SongRecord => {
    const airmeta = song.provider === 'airmeta'
    const platform = via ?? (airmeta ? song.aliases[0] : song)
    const songKey = song.match?.songKey ?? (airmeta ? `airmeta:song:${song.externalId}` : null)
    return {
      id: song.id,
      mediaKey: songKey ?? platformKey(song),
      source: platform ? { ...platform, mediaKey: platformKey(platform) } : null,
      title: song.title,
      artists: song.artists,
      album: song.album,
      coverUrl: song.coverUrl,
      durationMs: song.durationMs,
      held: song.held,
      identity: songKey
        ? { status: 'matched', songKey, albumKey: song.match?.albumKey ?? null }
        : song.match
          ? { status: 'not_found', songKey: null, albumKey: song.match.albumKey }
          : { status: 'pending', songKey: null, albumKey: null },
    }
  }
  const named = (song: StoredSong, key: string) => {
    if (toRecord(song).mediaKey === key) return true
    return [song, ...song.aliases].some((platform) => platform.provider !== 'airmeta' && platformKey(platform) === key)
  }
  const byKey = (mediaKey: string) => [...songs.values()].find((song) => named(song, mediaKey))
  const listedIds = new Set<string>()
  const repo: SongsRepo = {
    async record(inputs: readonly SongInput[]) {
      return inputs.map((input) => {
        const found = byKey(platformKey(input))
        const album = input.album
          ? {
              id: `album:${input.provider}:${input.album.externalId}`,
              provider: input.provider,
              externalId: input.album.externalId,
              title: input.album.title,
              artists: input.album.artists,
              releaseDate: input.album.releaseDate,
              coverUrl: input.album.coverUrl,
              discNumber: input.album.discNumber,
              trackNumber: input.album.trackNumber,
              refreshedAt: input.album.refreshed ? Date.now() : null,
            }
          : null
        if (found) {
          if (!found.match)
            Object.assign(found, { title: input.title, artists: input.artists, album: album ?? found.album })
          return found.id
        }
        return add({ ...input, album }).id
      })
    },
    async list(itemIds, via) {
      return itemIds.flatMap((id) => {
        const song = songs.get(id)
        const platform = via ? [song, ...(song?.aliases ?? [])].find((p) => p?.provider === via) : undefined
        return song ? [toRecord(song, platform)] : []
      })
    },
    async get(itemId) {
      const song = songs.get(itemId)
      return song ? toRecord(song) : null
    },
    async findByMediaKey(mediaKey) {
      if (!parseMediaKey(mediaKey)) return null
      const song = byKey(mediaKey)
      const via =
        song &&
        [song, ...song.aliases].find(
          (platform) => platform.provider !== 'airmeta' && platformKey(platform) === mediaKey,
        )
      return song ? toRecord(song, via) : null
    },
    async listFreshAlbums(provider, externalIds, since) {
      const albums = new Map<string, NonNullable<SongRecord['album']>>()
      for (const song of songs.values()) {
        const album = song.album
        if (album?.provider === provider && externalIds.includes(album.externalId) && (album.refreshedAt ?? 0) > since)
          albums.set(album.externalId, album)
      }
      return [...albums.values()]
    },
    async identify(itemId, match) {
      const song = songs.get(itemId)
      if (!song) return { itemId, mergedFrom: null }
      const holder = [...songs.values()].find(
        (other) => other.id !== itemId && toRecord(other).identity.songKey === match.songKey,
      )
      if (holder) {
        holder.aliases.push({ provider: song.provider, externalId: song.externalId }, ...song.aliases)
        songs.delete(itemId)
        return { itemId: holder.id, mergedFrom: itemId }
      }
      song.match = { songKey: match.songKey, albumKey: match.albumKey }
      return { itemId, mergedFrom: null }
    },
  }
  const listedRepo: ListedSongsRepo = {
    async listListed(provider, after, limit) {
      return [...songs.values()]
        .filter((song) => listedIds.has(song.id) && song.provider === provider && (after === null || song.id > after))
        .sort((a, b) => a.id.localeCompare(b.id))
        .slice(0, limit)
        .map((song) => toRecord(song))
    },
  }
  return {
    repo,
    listedRepo,
    add: (input: SongSeed) => toRecord(add(input)),
    song: (id: string) => songs.get(id),
    listed: listedIds,
  }
}

export function memoryPlaylists(songs: ReturnType<typeof memorySongs>) {
  const lists = new Map<
    string,
    { id: string; name: string; ownerUserId: string; coverUrl: string | null; at: number; deleted: boolean }
  >()
  const entries = new Map<string, Array<{ entryId: string; itemId: string; addedAt: number }>>()
  let next = 1
  const live = (id: string) => {
    const list = lists.get(id)
    return list && !list.deleted ? list : null
  }
  const listed = (listId: string) => {
    for (const entry of entries.get(listId) ?? []) songs.listed.add(entry.itemId)
  }
  const put = (listId: string, itemIds: readonly string[]) => {
    const kept = entries.get(listId) ?? []
    entries.set(listId, [
      ...kept,
      ...itemIds.map((itemId) => ({ entryId: `entry-${next++}`, itemId, addedAt: Date.now() })),
    ])
    listed(listId)
  }
  const record = (list: { id: string; name: string; ownerUserId: string; coverUrl: string | null; at: number }) => ({
    id: list.id,
    name: list.name,
    ownerUserId: list.ownerUserId,
    coverUrl: list.coverUrl,
    createdAt: new Date(list.at).toISOString(),
    updatedAt: new Date(list.at).toISOString(),
  })
  const withEntries = async (list: {
    id: string
    name: string
    ownerUserId: string
    coverUrl: string | null
    at: number
  }) => {
    const known = new Map(
      (await songs.repo.list((entries.get(list.id) ?? []).map((e) => e.itemId))).map((s) => [s.id, s]),
    )
    return {
      ...record(list),
      entries: (entries.get(list.id) ?? []).flatMap((entry) => {
        const song = known.get(entry.itemId)
        return song ? [{ entryId: entry.entryId, item: catalogSong(song) }] : []
      }),
    }
  }
  const repo: PlaylistsRepo = {
    async listVisible(userId, _filter, window) {
      const own = [...lists.values()].filter((list) => !list.deleted && list.ownerUserId === userId)
      const page = own.slice(window.offset, window.offset + window.limit)
      return { items: await Promise.all(page.map(withEntries)), total: own.length }
    },
    async get(id) {
      const list = live(id)
      return list ? withEntries(list) : null
    },
    async create({ ownerUserId, name, itemIds }) {
      const list = { id: `list-${next++}`, name, ownerUserId, coverUrl: null, at: Date.now(), deleted: false }
      lists.set(list.id, list)
      entries.set(list.id, [])
      put(list.id, itemIds)
      return record(list)
    },
    async delete(id) {
      const list = live(id)
      if (list) list.deleted = true
      entries.set(id, [])
    },
    async append(id, itemIds) {
      put(id, itemIds)
    },
    async removeEntry(id, entryId) {
      const kept = (entries.get(id) ?? []).filter((entry) => entry.entryId !== entryId)
      const removed = kept.length !== (entries.get(id) ?? []).length
      entries.set(id, kept)
      return removed
    },
    async reorder(id, entryIds) {
      const byId = new Map((entries.get(id) ?? []).map((entry) => [entry.entryId, entry]))
      entries.set(
        id,
        entryIds.flatMap((entryId) => byId.get(entryId) ?? []),
      )
    },
    async rename(id, name) {
      const list = live(id)
      if (list) list.name = name
    },
    async setCover(id, coverUrl) {
      const list = live(id)
      if (list) list.coverUrl = coverUrl
    },
    async replace(id, itemIds) {
      entries.set(id, [])
      put(id, itemIds)
    },
    async songs(id) {
      if (!live(id)) return []
      const known = new Map((await songs.repo.list((entries.get(id) ?? []).map((e) => e.itemId))).map((s) => [s.id, s]))
      return (entries.get(id) ?? []).flatMap((entry) => {
        const song = known.get(entry.itemId)
        return song ? [{ entryId: entry.entryId, song, addedAt: entry.addedAt }] : []
      })
    },
    async listIds() {
      return [...lists.values()].filter((list) => !list.deleted).map((list) => list.id)
    },
    async holdsSong(userId, itemId) {
      return [...lists.values()].some(
        (list) =>
          !list.deleted &&
          list.ownerUserId === userId &&
          (entries.get(list.id) ?? []).some((entry) => entry.itemId === itemId),
      )
    },
    async findTitleItems() {
      return []
    },
  }
  return { repo, lists, entries }
}

function catalogSong(song: SongRecord) {
  return {
    itemId: song.id,
    type: 'Audio',
    tmdbId: null,
    title: song.title,
    episodeTitle: null,
    seasonNumber: null,
    episodeNumber: null,
    year: null,
    overview: null,
    rating: null,
    posterPath: song.coverUrl,
    backdropPath: null,
    runtimeTicks: song.durationMs === null ? null : song.durationMs * 10_000,
  }
}

export function memorySongAvailability() {
  const answers = new Map<string, Map<string, SongAvailability>>()
  const repo: SongAvailabilityRepo = {
    async forItems(musicSourceId, itemIds) {
      const source = answers.get(musicSourceId) ?? new Map()
      return new Map(itemIds.flatMap((id) => (source.has(id) ? [[id, source.get(id) as SongAvailability]] : [])))
    },
    async save(musicSourceId, saved) {
      const source = answers.get(musicSourceId) ?? new Map()
      for (const answer of saved) source.set(answer.itemId, { ...answer })
      answers.set(musicSourceId, source)
    },
    async clear(musicSourceId) {
      answers.delete(musicSourceId)
    },
    async moveItem(fromItemId, toItemId) {
      for (const source of answers.values()) {
        const moved = source.get(fromItemId)
        if (!moved) continue
        source.delete(fromItemId)
        if (!source.has(toItemId)) source.set(toItemId, { ...moved, itemId: toItemId })
      }
    },
  }
  return { repo, answers }
}

export function memoryMemberState(works: MarkedWork[] = [], workOf?: (itemId: string) => MarkedWork | null) {
  const marks = new Map<string, Map<string, ItemMark>>()
  const places = new Map<string, Map<string, BookPlace & { updatedAt: number }>>()
  const of = (userId: string) => {
    const found = marks.get(userId) ?? new Map<string, ItemMark>()
    marks.set(userId, found)
    return found
  }
  const repo: MemberStateRepo = {
    async listMarked(userId, filter, page) {
      const own = of(userId)
      const named = new Set(works.map((work) => work.itemId))
      const others = workOf ? [...own.keys()].filter((id) => !named.has(id)).flatMap((id) => workOf(id) ?? []) : []
      const rows = [...works, ...others]
        .filter((work) => filter.types.includes(work.type))
        .flatMap((work) => {
          const mark = own.get(work.itemId)
          return mark ? [{ ...work, ...mark }] : []
        })
        .filter((row) =>
          filter.status === 'watched'
            ? row.playedAt !== null
            : filter.status === 'all'
              ? true
              : row.favoritedAt !== null && row.playedAt === null,
        )
        .filter((row) => !filter.onlyHeld || row.held)
      const sliced = page ? rows.slice(page.offset, page.offset + page.limit) : rows
      return { rows: sliced, total: rows.length }
    },
    async marksOf(userId, itemIds) {
      const own = of(userId)
      return new Map(itemIds.flatMap((id) => (own.has(id) ? [[id, { ...(own.get(id) as ItemMark) }]] : [])))
    },
    async setFavorite(userId, itemId, favoritedAt, now) {
      const own = of(userId)
      const mark = own.get(itemId) ?? { favoritedAt: null, playedAt: null, updatedAt: now }
      own.set(itemId, { ...mark, favoritedAt, updatedAt: now })
    },
    async favoriteSongs(userId, window) {
      const rows = [...of(userId)]
        .flatMap(([itemId, mark]) => (mark.favoritedAt === null ? [] : [{ itemId, favoritedAt: mark.favoritedAt }]))
        .sort((a, b) => b.favoritedAt - a.favoritedAt || a.itemId.localeCompare(b.itemId))
      return { rows: window ? rows.slice(window.offset, window.offset + window.limit) : rows, total: rows.length }
    },
    async listMarkedTitles() {
      const titles = new Map<string, { kind: 'movie' | 'tv'; tmdbId: number }>()
      for (const own of marks.values()) {
        for (const work of works) {
          if (!own.has(work.itemId) || work.tmdbId === null) continue
          if (work.type === 'Movie') titles.set(`movie:${work.tmdbId}`, { kind: 'movie', tmdbId: work.tmdbId })
          if (work.type === 'Series') titles.set(`tv:${work.tmdbId}`, { kind: 'tv', tmdbId: work.tmdbId })
        }
      }
      return [...titles.values()]
    },
    async placesOf(userId, itemIds) {
      const own = places.get(userId) ?? new Map()
      return new Map(itemIds.flatMap((id) => (own.has(id) ? [[id, own.get(id)]] : [])))
    },
    async savePlace(userId, itemId, place, finished, now) {
      const own = places.get(userId) ?? new Map()
      own.set(itemId, { ...place, updatedAt: now })
      places.set(userId, own)
      const mark = of(userId).get(itemId) ?? { favoritedAt: null, playedAt: null, updatedAt: now }
      of(userId).set(itemId, { ...mark, playedAt: finished ? now : null, updatedAt: now })
    },
  }
  const playStates: Pick<PlayStateRepo, 'listStates' | 'saveStates' | 'listTitleItemIds'> = {
    async listStates(userId, itemIds) {
      const own = of(userId)
      return itemIds.flatMap((itemId) => {
        const mark = own.get(itemId)
        if (!mark) return []
        const at = new Date(mark.playedAt ?? mark.updatedAt).toISOString()
        return [
          {
            itemId,
            positionTicks: 0,
            isPlayed: mark.playedAt !== null,
            playCount: mark.playedAt !== null ? 1 : 0,
            lastPlayedAt: mark.playedAt === null ? null : at,
            updatedAt: at,
          },
        ]
      })
    },
    async saveStates(userId, states) {
      const own = of(userId)
      for (const state of states) {
        const updatedAt = Date.parse(state.updatedAt)
        const mark = own.get(state.itemId) ?? { favoritedAt: null, playedAt: null, updatedAt }
        own.set(state.itemId, {
          ...mark,
          playedAt: state.isPlayed ? Date.parse(state.lastPlayedAt ?? state.updatedAt) : null,
          updatedAt,
        })
      }
    },
    async listTitleItemIds() {
      return []
    },
  }
  const mark = (userId: string, itemId: string, value: Partial<ItemMark>) => {
    const own = of(userId)
    own.set(itemId, { favoritedAt: null, playedAt: null, updatedAt: 0, ...own.get(itemId), ...value })
  }
  return { repo, marks, places, mark, playStates }
}

export function memoryCatalog(known: readonly CatalogKey[] = []) {
  const items = new Set(known.map(catalogItemId))
  const described: Array<Omit<FilePlacement, 'mediaInfo'>> = []
  const catalog: Pick<LibraryCatalog, 'describe' | 'knows' | 'find'> = {
    async describe(placement) {
      described.push(placement)
      const ids = placement.items.map((node) => catalogItemId(node.key))
      for (const id of ids) items.add(id)
      return ids
    },
    async knows(key) {
      return items.has(catalogItemId(key))
    },
    async find(key) {
      const id = catalogItemId(key)
      return items.has(id) ? id : null
    },
  }
  return { catalog, items, described }
}

export function catalogItemId(key: CatalogKey): string {
  return JSON.stringify(key)
}

export function markedTitles(memberState: ReturnType<typeof memoryMemberState>, userId: string) {
  const iso = (at: number | null) => (at === null ? null : new Date(at).toISOString())
  const marks = () => memberState.marks.get(userId) ?? new Map<string, ItemMark>()
  const mediaKeyOf = (itemId: string) => {
    const key = JSON.parse(itemId) as { type: string; externalId: string }
    return `tmdb:${key.type === 'Movie' ? 'movie' : 'tv'}:${key.externalId}`
  }
  return {
    get(mediaKey: string) {
      const itemId = [...marks().keys()].find((id) => mediaKeyOf(id) === mediaKey)
      const mark = itemId ? marks().get(itemId) : undefined
      return mark ? { savedAt: iso(mark.favoritedAt), watchedAt: iso(mark.playedAt) } : undefined
    },
    keys() {
      return [...marks().keys()].map(mediaKeyOf)
    },
  }
}

export function memoryCoverCollage(origin: string | null = 'https://airtrove.test') {
  const prefix = (listId: string) => `${origin}/api/playlist-covers/${listId}/`
  const collage: CoverCollage = {
    async addressOf(listId, sources) {
      return origin ? `${prefix(listId)}${encodeURIComponent(sources.join('|'))}.jpg` : null
    },
    isAddressOf: (url, listId) => url.startsWith(prefix(listId)),
    async compose(sources) {
      return sources.length > 0 ? new Response(sources.join('|'), { headers: { 'Content-Type': 'image/jpeg' } }) : null
    },
  }
  return collage
}
