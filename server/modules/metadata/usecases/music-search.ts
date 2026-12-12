import {
  type ComposedMusicSearch,
  type MetadataReadOptions,
  MusicProviderError,
  type MusicSearchBatch,
  type RecordingEvidence,
  type RecordingQuery,
} from '../ports'
import { bookListResults } from './books'
import type { Deps } from './deps'

export async function recordingCandidates(
  search: ComposedMusicSearch,
  input: RecordingQuery,
  options?: MetadataReadOptions,
) {
  const read = search.recordings
  if (!read) throw new Error('Recording search is unavailable.')
  const first = await read(input, 1, options)
  if (first.totalPages > 10) return []
  const results: RecordingEvidence[] = [...first.items]
  for (let page = 2; page <= first.totalPages; page++) {
    const next = await read(input, page, options)
    if (next.total !== first.total || next.totalPages !== first.totalPages)
      throw new MusicProviderError('Incomplete recording search.', 502, 'MUSIC_SEARCH_FAILED')
    results.push(...next.items)
  }
  if (results.length !== first.total || new Set(results.map((row) => row.id)).size !== results.length)
    throw new MusicProviderError('Incomplete recording search.', 502, 'MUSIC_SEARCH_FAILED')
  return results
}
export function musicSearch(deps: Deps, options?: MetadataReadOptions) {
  const search = deps.composedMusicSearch
  if (!search) throw new Error('Music search requires the composed AirMeta search.')
  const base: Omit<ComposedMusicSearch, 'recordings'> = {
    albums: (input) => search.albums(input, options),
    artists: (q) => search.artists(q, options),
    songs: (q) => search.songs(q, options),
  }
  return {
    ...base,
    recordings: search.recordings && ((input: RecordingQuery) => recordingCandidates(search, input, options)),
  }
}

export function musicSearchBatch(deps: Deps): MusicSearchBatch {
  const batch = deps.musicSearchBatch
  if (!batch) throw new Error('Batch music search requires the AirMeta batch reads.')
  return batch
}

export async function multiSearch(
  deps: Deps,
  input: { q: string; pageSize: number; language?: string },
  options?: MetadataReadOptions,
) {
  const search = deps.composedMultiSearch
  if (!search) throw new Error('Multi search requires the composed AirMeta search.')
  const result = await search.search(input, options)
  return {
    albums: result.albums,
    artists: result.artists,
    songs: result.songs,
    books: {
      items: bookListResults(result.books.items),
      degraded: result.books.degraded,
    },
    degraded: result.degraded,
  }
}
