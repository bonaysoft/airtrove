import type { MusicPlaylist, MusicPlaylistTrack, MusicProfile, MusicRelease } from '../../ports'
import type { NeteaseAlbum, NeteasePlaylist, NeteaseProfile, NeteaseSong } from './types'

export function toProfile(value: NeteaseProfile | undefined): MusicProfile | null {
  if (!value?.userId || !value.nickname) return null
  return { externalAccountId: String(value.userId), displayName: value.nickname, avatarUrl: value.avatarUrl ?? null }
}

export function toPlaylist(value: NeteasePlaylist): MusicPlaylist | null {
  if (!value.id || !value.name) return null
  return {
    externalId: String(value.id),
    title: value.name,
    description: value.description ?? null,
    coverUrl: value.coverImgUrl ?? null,
    ownerName: value.creator?.nickname ?? null,
    trackCount: value.trackCount ?? 0,
    remoteUpdatedAt: value.updateTime ? new Date(value.updateTime).toISOString() : null,
  }
}

export function toTrack(value: NeteaseSong): MusicPlaylistTrack | null {
  if (!value.id || !value.name) return null
  return {
    provider: 'netease',
    externalId: String(value.id),
    title: value.name,
    artists: (value.ar ?? []).flatMap((artist) => (artist.name ? [artist.name] : [])),
    release: value.al?.id
      ? {
          externalId: String(value.al.id),
          title: value.al.name ?? '',
          artists: [],
          releaseDate: null,
          coverUrl: value.al.picUrl ?? null,
          discNumber: positiveInteger(value.cd),
          trackNumber: positiveInteger(value.no),
        }
      : null,
    coverUrl: value.al?.picUrl ?? null,
    durationMs: value.dt ?? null,
  }
}

export function toRelease(value: NeteaseAlbum | undefined): MusicRelease | null {
  if (!value?.id || !value.name) return null
  const artists = (value.artists ?? []).flatMap((artist) => (artist.name ? [artist.name] : []))
  if (artists.length === 0 && value.artist?.name) artists.push(value.artist.name)
  return {
    externalId: String(value.id),
    title: value.name,
    artists,
    releaseDate: timestampDate(value.publishTime),
    coverUrl: value.picUrl ?? null,
  }
}

function timestampDate(value: number | undefined): string | null {
  if (!value || !Number.isFinite(value)) return null
  const date = new Date(value)
  return Number.isNaN(date.getTime()) ? null : date.toISOString().slice(0, 10)
}

function positiveInteger(value: string | number | undefined): number | null {
  if (typeof value === 'number') return Number.isInteger(value) && value > 0 ? value : null
  const match = value?.match(/\d+/)
  if (!match) return null
  const parsed = Number(match[0])
  return Number.isInteger(parsed) && parsed > 0 ? parsed : null
}
