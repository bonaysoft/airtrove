import { Hono } from 'hono'
import { registerBookRoutes } from './books'
import { registerCollectionRoutes } from './collections'
import type { PublicShelfEnv, ShelfEnv } from './env'
import { registerFavoriteSongRoutes } from './favorite-songs'
import { registerMarkRoutes } from './marks'
import { registerPlaybackRoutes } from './playback'
import { registerPublicPlaylistCoverRoutes } from './playlist-covers'
import { registerPlaylistRoutes } from './playlists'

function routesOf(register: (routes: Hono<ShelfEnv>) => void): Hono<ShelfEnv> {
  const routes = new Hono<ShelfEnv>()
  register(routes)
  return routes
}

export const favoriteSongRoutes = routesOf(registerFavoriteSongRoutes)
export const bookPlaceRoutes = routesOf(registerBookRoutes)
export const markRoutes = routesOf(registerMarkRoutes)
export const collectionRoutes = routesOf(registerCollectionRoutes)
export const playlistRoutes = routesOf(registerPlaylistRoutes)
export const playStateRoutes = routesOf(registerPlaybackRoutes)

export const publicPlaylistCoverRoutes = (() => {
  const routes = new Hono<PublicShelfEnv>()
  registerPublicPlaylistCoverRoutes(routes)
  return routes
})()
