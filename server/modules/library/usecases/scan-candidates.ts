import { MetadataBusyError } from '@server/kernel/errors'
import {
  BookProviderError,
  getBook,
  isbnKey,
  type MusicSearchBatch,
  type MusicSearchInput,
  musicSearch,
  musicSearchBatch,
  readBookPage,
  resolveSourceTarget,
} from '@server/modules/metadata'
import { airMetaIdOf } from '@shared/media-key'
import type { StorageScanCollectionType, StorageScanFileCandidate, StorageScanFileGuess } from '@shared/types/library'
import type { MusicArtistSearchItem } from '@shared/types/metadata'
import type { StorageDirectories } from '@shared/types/storage'
import { normalizeMatchName, readIsbn } from '@tftt/airfin-core'
import { folderOf } from '../domain/scan-path'
import type { ScanGuess } from '../ports'
import type { LibraryKindDeps, ScanMemo } from './kinds/kind'
import { rankScanAlbums, rankScanBooks } from './named-scan-candidates'
import { audiobookChapterGroup } from './storage-layout'
import { rankScanCandidates } from './video-scan-candidates'

const SEARCH_SIZE = 10

export interface ScannedFile {
  collectionType: StorageScanCollectionType
  path: string
  guess: ScanGuess
  root?: string
  directories?: StorageDirectories | null
}

export function scanCandidates(
  deps: LibraryKindDeps,
  file: ScannedFile,
  memo?: ScanMemo,
): Promise<StorageScanFileCandidate[]> {
  if (!memo) return searchCandidates(deps, file)
  const key = candidatesKey(file)
  let found = memo.get(key)
  if (!found) {
    found = searchCandidates(deps, file, memo)
    memo.set(key, found)
  }
  return found
}

export async function prefetchCandidates(
  deps: LibraryKindDeps,
  files: readonly ScannedFile[],
  memo: ScanMemo,
): Promise<void> {
  const folders = albumFolders(files, memo)
  if (folders.length === 0) return
  const found = await albumMatches(
    musicSearchBatch(deps),
    folders.map(({ file }) => file.guess),
    memo,
  )
  for (const [index, { key, file }] of folders.entries()) {
    const candidates = found[index]
    if (candidates) {
      memo.set(key, Promise.resolve(candidates))
      continue
    }
    await searchOneFolder(deps, key, file, memo)
  }
}

export function scanGroupKey({
  collectionType,
  path,
  root = '',
  directories,
}: Omit<ScannedFile, 'guess'>): string | null {
  if (collectionType === 'music') return `music:${folderOf(path)}/`
  if (collectionType !== 'books') return null
  const folder = audiobookChapterGroup(path, root, directories)
  return folder === null ? null : JSON.stringify([folder, readIsbn(path)])
}

function candidatesKey(file: ScannedFile): string {
  const group = scanGroupKey(file)
  if (group) return group
  const { guess } = file
  if (file.collectionType === 'tvshows' && guess.seasonNumber === null && guess.episodeNumber !== null) {
    return `numbered:${JSON.stringify([guess.title, guess.year])}`
  }
  return `${file.collectionType}:${file.path}`
}

function albumFolders(files: readonly ScannedFile[], memo: ScanMemo): { key: string; file: ScannedFile }[] {
  const folders = new Map<string, ScannedFile>()
  for (const file of files) {
    if (file.collectionType !== 'music' || !file.guess.title.trim()) continue
    const key = candidatesKey(file)
    if (memo.has(key) || folders.has(key)) continue
    folders.set(key, file)
  }
  return [...folders].map(([key, file]) => ({ key, file }))
}

async function searchOneFolder(deps: LibraryKindDeps, key: string, file: ScannedFile, memo: ScanMemo): Promise<void> {
  const found = searchCandidates(deps, file, memo)
  memo.set(key, found)
  try {
    await found
  } catch (error) {
    if (error instanceof MetadataBusyError) throw error
  }
}

async function searchCandidates(
  deps: LibraryKindDeps,
  file: ScannedFile,
  memo?: ScanMemo,
): Promise<StorageScanFileCandidate[]> {
  const { guess } = file
  if (file.collectionType === 'music') return albumCandidates(deps, guess, memo)
  if (file.collectionType === 'books') return bookCandidates(deps, file.path, guess)
  if (!guess.title.trim()) return []
  const results = await deps.mediaProvider.search(await resolveSourceTarget(deps, 'tmdb'), guess.title)
  return rankScanCandidates(guess, file.collectionType, results)
}

function albumQuery(guess: StorageScanFileGuess): MusicSearchInput {
  const query = titleQuery(guess)
  return guess.creator ? { ...query, artist: guess.creator } : query
}

function titleQuery(guess: StorageScanFileGuess): MusicSearchInput {
  return { q: guess.title, page: 1, pageSize: SEARCH_SIZE }
}

async function albumCandidates(deps: LibraryKindDeps, guess: StorageScanFileGuess, memo?: ScanMemo) {
  if (!guess.title.trim()) return []
  const search = musicSearch(deps)
  const reads: MusicSearchBatch = {
    albums: (inputs) =>
      Promise.all(
        inputs.map(async (input) => {
          const page = await search.albums(input)
          if (!answered(page)) throw new Error('Incomplete album search.')
          return page
        }),
      ),
    artists: (names) =>
      Promise.all(
        names.map(async (name) => {
          const found = await search.artists(name)
          if (!artistsAnswered(found)) throw new Error('Incomplete artist search.')
          return found
        }),
      ),
  }
  const [found] = await albumMatches(reads, [guess], memo)
  return found ?? []
}

type Page = Awaited<ReturnType<MusicSearchBatch['albums']>>[number]
type Artists = Awaited<ReturnType<MusicSearchBatch['artists']>>[number]
const answered = (page: Page | undefined): page is NonNullable<Page> =>
  Boolean(page && (!page.degraded || page.results.length > 0))
const artistsAnswered = (found: Artists | undefined): found is NonNullable<Artists> =>
  Boolean(found && (!found.degraded || found.items.length > 0))

async function albumMatches(
  reads: MusicSearchBatch,
  guesses: readonly StorageScanFileGuess[],
  memo?: ScanMemo,
): Promise<(StorageScanFileCandidate[] | null)[]> {
  const pages = await reads.albums(guesses.map(albumQuery))
  const empty = pages.map((page) => answered(page) && page.results.length === 0)
  const found = guesses.map((guess, index) => {
    const page = pages[index]
    return answered(page) ? rankScanAlbums(guess, page.results) : null
  })

  const unconfirmed = guesses.flatMap((guess, index) =>
    guess.creator && found[index] && !found[index].some((candidate) => candidate.best) ? [index] : [],
  )
  const artists = await artistIds(
    reads,
    unconfirmed.map((index) => guesses[index]!.creator!),
    memo,
  )
  const scoped = unconfirmed.flatMap((index) => {
    const artist = artists.get(guesses[index]!.creator!)
    if (artist === undefined) found[index] = null
    return artist ? [{ index, artistId: artist }] : []
  })
  if (scoped.length > 0) {
    const scopedPages = await reads.albums(
      scoped.map(({ index, artistId }) => ({ ...titleQuery(guesses[index]!), artistId })),
    )
    scoped.forEach(({ index }, position) => {
      const page = scopedPages[position]
      if (!answered(page)) found[index] = null
      else if (page.results.length > 0) {
        found[index] = rankScanAlbums(guesses[index]!, page.results)
        empty[index] = false
      }
    })
  }

  const misses = guesses.flatMap((guess, index) => (guess.creator && found[index] && empty[index] ? [index] : []))
  if (misses.length > 0) {
    const retried = await reads.albums(misses.map((index) => titleQuery(guesses[index]!)))
    misses.forEach((index, position) => {
      const page = retried[position]
      found[index] = answered(page) ? rankScanAlbums(guesses[index]!, page.results) : null
    })
  }
  return found
}

async function artistIds(
  reads: MusicSearchBatch,
  names: readonly string[],
  memo?: ScanMemo,
): Promise<Map<string, string | null | undefined>> {
  const known = memo?.artists ?? new Map<string, string | null>()
  if (memo) memo.artists = known
  const unknown = [...new Set(names)].filter((name) => !known.has(name))
  if (unknown.length > 0) {
    const pages = await reads.artists(unknown)
    unknown.forEach((name, index) => {
      const page = pages[index]
      if (artistsAnswered(page)) known.set(name, artistNamed(name, page.items))
    })
  }
  return new Map(names.map((name) => [name, known.get(name)]))
}

function artistNamed(name: string, artists: readonly MusicArtistSearchItem[]): string | null {
  const wanted = normalizeMatchName(name)
  const artist = artists.find((item) =>
    [item.name, ...(item.names ?? []).map(({ value }) => value)].some(
      (written) => normalizeMatchName(written) === wanted,
    ),
  )
  return artist ? airMetaIdOf(artist.mediaKey, 'artist') : null
}

async function bookCandidates(
  deps: LibraryKindDeps,
  path: string,
  guess: ScanGuess,
): Promise<StorageScanFileCandidate[]> {
  const isbn = readIsbn(path)
  if (isbn) {
    const book = await getBook(deps, isbnKey(isbn)).catch((error: unknown) => {
      if (error instanceof BookProviderError && error.status === 404) return null
      throw error
    })
    if (book) {
      const { mediaKey, title, authors, languages, firstPublishYear, coverUrl, isbnCandidates, aliases } = book
      const found = { mediaKey, title, authors, languages, firstPublishYear, coverUrl, isbnCandidates, aliases }
      return [
        {
          kind: 'book',
          book: { ...found, names: book.names, authorRefs: book.authorRefs, editionKeys: [] },
          reason: 'isbn',
          best: true,
        },
      ]
    }
  }
  if (!guess.title.trim()) return []
  const search = (q: string) => readBookPage(deps, 'works', 1, SEARCH_SIZE, { q })
  if (guess.yearMayBeTitle) {
    const [direct, numeric] = await Promise.all([search(guess.title), search(`${guess.year} ${guess.title}`)])
    return rankScanBooks(guess, [...direct.results, ...numeric.results])
  }
  let { results } = await search([guess.title, guess.creator].filter(Boolean).join(' '))
  if (results.length === 0 && guess.creator) results = (await search(guess.title)).results
  return rankScanBooks(guess, results)
}
