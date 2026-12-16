export interface NeteaseArtist {
  name?: string
}

export interface NeteaseProfile {
  userId?: number
  nickname?: string
  avatarUrl?: string
}

export interface NeteasePlaylist {
  id?: number
  name?: string
  description?: string | null
  coverImgUrl?: string
  trackCount?: number
  updateTime?: number
  creator?: { nickname?: string }
}

export interface NeteaseSong {
  id?: number
  name?: string
  dt?: number
  no?: number
  cd?: string | number
  ar?: NeteaseArtist[]
  al?: { id?: number; name?: string; picUrl?: string }
}

export interface NeteaseAlbum {
  id?: number
  name?: string
  publishTime?: number
  picUrl?: string
  artist?: NeteaseArtist
  artists?: NeteaseArtist[]
}
