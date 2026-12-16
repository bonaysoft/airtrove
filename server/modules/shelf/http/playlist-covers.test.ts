import { memoryCoverCollage, memoryPlaylists, memorySongs } from '@server/test-support/memory-music'
import { Hono } from 'hono'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { CoverCollage } from '../ports'
import type { ShelfDeps } from '../usecases/deps'
import type { PublicShelfEnv } from './env'
import { registerPublicPlaylistCoverRoutes } from './playlist-covers'

const kept = new Map<string, Response>()

beforeEach(() => {
  vi.stubGlobal('caches', {
    open: async () => ({
      match: async (url: string) => kept.get(url)?.clone(),
      put: async (url: string, response: Response) => {
        kept.set(url, response)
      },
    }),
  })
})

afterEach(() => {
  kept.clear()
  vi.unstubAllGlobals()
})

async function serve(collage: CoverCollage = memoryCoverCollage()) {
  const songs = memorySongs()
  const lists = memoryPlaylists(songs)
  const deps = { playlistsRepo: lists.repo, coverCollage: collage } as never as ShelfDeps
  const app = new Hono<PublicShelfEnv>()
  app.use('*', async (c, next) => {
    c.set('deps', deps)
    await next()
  })
  registerPublicPlaylistCoverRoutes(app)
  const waits: Promise<unknown>[] = []
  const execution = { waitUntil: (work: Promise<unknown>) => waits.push(work), passThroughOnException() {}, props: {} }
  const get = async (path: string) => {
    const response = await app.request(path, {}, { PUBLIC_APP_ORIGIN: 'https://airtrove.test' }, execution as never)
    await Promise.all(waits)
    return response
  }
  const playlist = async (...covers: string[]) =>
    lists.repo.create({
      ownerUserId: 'user-1',
      name: 'Mix',
      itemIds: covers.map((coverUrl, index) => songs.add({ provider: 'netease', externalId: `${index}`, coverUrl }).id),
    })
  return { get, playlist, lists }
}

const FILE = '0123456789abcdef.jpg'

describe('playlist cover address [spec: playlists/collage-cover]', () => {
  it('serves the collage without sign-in, kept for good, and draws it once', async () => {
    const compose = vi.fn(memoryCoverCollage().compose)
    const { get, playlist } = await serve({ ...memoryCoverCollage(), compose })
    const list = await playlist('https://img.test/1.jpg', 'https://img.test/2.jpg')

    const first = await get(`/playlist-covers/${list.id}/${FILE}`)
    const again = await get(`/playlist-covers/${list.id}/${FILE}`)

    expect(first.status).toBe(200)
    expect(first.headers.get('content-type')).toBe('image/jpeg')
    expect(first.headers.get('cache-control')).toBe('public, max-age=31536000, immutable')
    expect(await first.text()).toBe('https://img.test/1.jpg|https://img.test/2.jpg')
    expect(await again.text()).toBe('https://img.test/1.jpg|https://img.test/2.jpg')
    expect(compose).toHaveBeenCalledOnce()
  })

  it('redirects to the first cover for the hour when the collage cannot be drawn', async () => {
    const { get, playlist } = await serve({ ...memoryCoverCollage(), compose: async () => null })
    const list = await playlist('https://img.test/1.jpg', 'https://img.test/2.jpg')

    const response = await get(`/playlist-covers/${list.id}/${FILE}`)

    expect(response.status).toBe(302)
    expect(response.headers.get('location')).toBe('https://img.test/1.jpg')
    expect(response.headers.get('cache-control')).toBe('public, max-age=3600')
  })

  it('finds no cover for a playlist that is gone or holds no cover, or an address it never gave', async () => {
    const { get, playlist, lists } = await serve()
    const gone = await playlist('https://img.test/1.jpg')
    await lists.repo.delete(gone.id)
    const bare = await playlist()

    expect((await get(`/playlist-covers/${gone.id}/${FILE}`)).status).toBe(404)
    expect((await get(`/playlist-covers/${bare.id}/${FILE}`)).status).toBe(404)
    expect((await get(`/playlist-covers/${bare.id}/cover.png`)).status).toBe(400)
  })
})
