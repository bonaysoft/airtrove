import { type CatalogEntry, imageUrl } from '@server/modules/library'
import type { ShelfDeps } from './deps'

export const COLLAGE_CELLS = 4
const AIRTROVE_PATH = '/api/'

export function collageSources(entries: readonly { item: CatalogEntry }[]): string[] {
  const sources: string[] = []
  for (const { item } of entries) {
    if (item.posterPath?.startsWith(AIRTROVE_PATH)) continue
    const url = imageUrl(item.posterPath, 'w342')
    if (url && !sources.includes(url)) sources.push(url)
    if (sources.length === COLLAGE_CELLS) break
  }
  return sources
}

export async function refreshPlaylistCover(deps: ShelfDeps, listId: string): Promise<void> {
  const playlist = await deps.playlistsRepo.get(listId)
  if (!playlist) return
  if (playlist.coverUrl && !deps.coverCollage.isAddressOf(playlist.coverUrl, listId)) return
  const sources = collageSources(playlist.entries)
  await deps.playlistsRepo.setCover(
    listId,
    sources.length > 0 ? await deps.coverCollage.addressOf(listId, sources) : null,
  )
}

export async function givePlaylistCover(deps: ShelfDeps, listId: string, coverUrl: string | null): Promise<void> {
  if (coverUrl) {
    await deps.playlistsRepo.setCover(listId, coverUrl)
    return
  }
  const playlist = await deps.playlistsRepo.get(listId)
  if (playlist?.coverUrl && !deps.coverCollage.isAddressOf(playlist.coverUrl, listId)) {
    await deps.playlistsRepo.setCover(listId, null)
  }
  await refreshPlaylistCover(deps, listId)
}

export async function refreshPlaylistCovers(deps: ShelfDeps): Promise<void> {
  for (const listId of await deps.playlistsRepo.listIds()) await refreshPlaylistCover(deps, listId)
}

export async function readPlaylistCollage(
  deps: ShelfDeps,
  listId: string,
): Promise<{ image: Response } | { fallback: string } | null> {
  const playlist = await deps.playlistsRepo.get(listId)
  const sources = playlist ? collageSources(playlist.entries) : []
  const [first] = sources
  if (!first) return null
  const image = await deps.coverCollage.compose(sources)
  return image ? { image } : { fallback: first }
}
