import { MetadataBusyError } from '@server/kernel/errors'
import {
  BookProviderError,
  getBook,
  isbnKey,
  musicSearch,
  musicSearchBatch,
  readBookPage,
  resolveSourceTarget,
} from '@server/modules/metadata'
import type { StorageScanCollectionType, StorageScanFileCandidate, StorageScanFileGuess } from '@shared/types/library'
import type { StorageDirectories } from '@shared/types/storage'
import { readIsbn } from '@tftt/airfin-core'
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
    found = searchCandidates(deps, file)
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
  const batch = musicSearchBatch(deps)
  const pages = await batch.albums(folders.map(({ file }) => albumQuery(file.guess)))
  const misses = folders.flatMap(({ file }, index) =>
    !pages[index]?.degraded && pages[index]?.results.length === 0 && file.guess.creator ? [index] : [],
  )
  if (misses.length > 0) {
    const retried = await batch.albums(misses.map((index) => titleQuery(folders[index]!.file.guess)))
    misses.forEach((index, position) => {
      pages[index] = retried[position] ?? null
    })
  }
  for (const [index, { key, file }] of folders.entries()) {
    const page = pages[index]
    if (page && !page.degraded) {
      memo.set(key, Promise.resolve(rankScanAlbums(file.guess, page.results)))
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
  return scanGroupKey(file) ?? `${file.collectionType}:${file.path}`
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
  const found = searchCandidates(deps, file)
  memo.set(key, found)
  try {
    await found
  } catch (error) {
    if (error instanceof MetadataBusyError) throw error
  }
}

async function searchCandidates(deps: LibraryKindDeps, file: ScannedFile): Promise<StorageScanFileCandidate[]> {
  const { guess } = file
  if (file.collectionType === 'music') return albumCandidates(deps, guess)
  if (file.collectionType === 'books') return bookCandidates(deps, file.path, guess)
  if (!guess.title.trim()) return []
  const results = await deps.mediaProvider.search(await resolveSourceTarget(deps, 'tmdb'), guess.title)
  return rankScanCandidates(guess, file.collectionType, results)
}

function albumQuery(guess: StorageScanFileGuess) {
  const query = { q: guess.title, page: 1, pageSize: SEARCH_SIZE }
  return guess.creator ? { ...query, artist: guess.creator } : query
}

function titleQuery(guess: StorageScanFileGuess) {
  return { q: guess.title, page: 1, pageSize: SEARCH_SIZE }
}

async function albumCandidates(deps: LibraryKindDeps, guess: StorageScanFileGuess) {
  if (!guess.title.trim()) return []
  const search = musicSearch(deps)
  let page = await search.albums(albumQuery(guess))
  if (!page.degraded && page.results.length === 0 && guess.creator) page = await search.albums(titleQuery(guess))
  if (page.degraded) throw new Error('Incomplete album search.')
  return rankScanAlbums(guess, page.results)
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
    if (book && !book.degraded) {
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
