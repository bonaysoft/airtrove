import { creditNames } from '@server/modules/metadata'
import { withoutNationalityMark } from '@shared/media-names'
import type { StorageScanFileCandidate, StorageScanFileGuess } from '@shared/types/library'
import type { BookAuthorRef, BookSearchItem, CatalogName, MusicAlbumSearchItem } from '@shared/types/metadata'
import {
  type AlbumCandidateSource,
  type CandidateName,
  type RankedCandidate,
  rankAlbumCandidates,
  rankBookCandidates,
} from '@tftt/airfin-core'
import { MAX_SCAN_CANDIDATES, titleReason } from '../domain/scan-match'
import type { ScanGuess } from '../ports'
import { namesAlbumLoosely } from './album-folder-title'

export function unambiguousMatch(guess: ScanGuess, found: readonly StorageScanFileCandidate[]) {
  const best = found.find((candidate) => candidate.best)
  if (!best || best.kind === 'video') return null
  const year = guess.yearMayBeTitle ? null : guess.year
  const matchesYear = (candidate: StorageScanFileCandidate) =>
    year !== null &&
    (candidate.kind === 'album'
      ? Number(candidate.album.releaseYear) === year
      : candidate.kind === 'book' && candidate.book.firstPublishYear === year)
  const tied = found.filter(
    (candidate) =>
      candidate !== best && candidate.reason === best.reason && matchesYear(candidate) === matchesYear(best),
  )
  if (!tied.length) return best
  if (best.kind !== 'album' || !guess.creator) return null
  const peers = [best, ...tied]
  const lead = best.album.artists[0]?.id
  if (
    !lead ||
    peers.some(
      (c) => c.kind !== 'album' || c.album.artists[0]?.id !== lead || c.album.releaseYear !== best.album.releaseYear,
    )
  )
    return null
  const official = peers.filter((c) => c.kind === 'album' && c.album.releaseStatuses?.includes('Official'))
  if (official.length !== 1) return null
  const confirmed = peers.every(
    (c) =>
      c === official[0] ||
      (c.kind === 'album' &&
        c.album.releaseStatuses?.length &&
        c.album.releaseStatuses.every((s) => s === 'Promotion' || s === 'Bootleg')),
  )
  return confirmed ? official[0]! : null
}

export function rankScanAlbums(
  guess: StorageScanFileGuess,
  results: readonly MusicAlbumSearchItem[],
): StorageScanFileCandidate[] {
  const albums = new Map(results.map((album) => [album.albumId, album]))
  const sources = Array.from(albums.values(), (album) => ({
    id: album.albumId,
    title: album.title,
    names: candidateNames(album.names),
    releaseYear: album.releaseYear ? Number(album.releaseYear) : null,
    artist: album.artist,
    artists: creditNames(album.artists),
  }))
  return rankAlbumsByFolderTitle(guess, sources)
    .slice(0, MAX_SCAN_CANDIDATES)
    .map((ranked, index) => {
      const { reason, best } = scanRank(guess, ranked, index)
      return {
        kind: 'album',
        album: albums.get(ranked.candidate.id)!,
        reason,
        best: best && Boolean(guess.creator || ranked.yearMatched),
      }
    })
}

function rankAlbumsByFolderTitle(guess: StorageScanFileGuess, sources: readonly AlbumCandidateSource[]) {
  const ranked = rankAlbumCandidates(guess, sources)
  const artist = guess.creator
  if (!artist || ranked[0]?.matchedName) return ranked
  const loose = ranked.flatMap(({ candidate, creditMatched }) => {
    const name = creditMatched && candidate.names.find(({ value }) => namesAlbumLoosely(guess.title, value, artist))
    return name ? [{ id: candidate.id, name }] : []
  })
  if (loose.length === 0) return ranked
  const reranked = rankAlbumCandidates({ ...guess, title: loose[0]!.name.value }, sources)
  const named = new Set(reranked.filter(({ matchedName }) => matchedName).map(({ candidate }) => candidate.id))
  return loose.every(({ id }) => named.has(id)) ? reranked : ranked
}

export function bookAuthorNames(book: {
  authors: readonly string[]
  authorRefs?: readonly BookAuthorRef[] | null
}): string[] {
  return [...new Set([...book.authors, ...creditNames(book.authorRefs ?? [])].map(withoutNationalityMark))]
}

export function rankScanBooks(guess: ScanGuess, results: readonly BookSearchItem[]): StorageScanFileCandidate[] {
  const books = new Map(results.map((book) => [book.mediaKey, book]))
  const sources = Array.from(books.values(), (book) => ({
    id: book.mediaKey,
    title: book.title,
    names: candidateNames(book.names, book.aliases),
    firstPublishYear: book.firstPublishYear,
    authors: bookAuthorNames(book),
  }))
  return rankBookCandidates(guess, sources)
    .slice(0, MAX_SCAN_CANDIDATES)
    .map((ranked, index) => ({
      kind: 'book',
      book: books.get(ranked.candidate.id)!,
      ...scanRank(guess, ranked, index),
    }))
}

function scanRank(
  guess: ScanGuess,
  { matchedName, creditMatched, yearMatched }: RankedCandidate,
  index: number,
): Pick<StorageScanFileCandidate, 'reason' | 'best'> {
  const confirmed = creditMatched || (!guess.creator && (!guess.yearMayBeTitle || yearMatched))
  return {
    reason: confirmed ? titleReason(Boolean(matchedName), creditMatched, yearMatched) : 'search',
    best: index === 0 && Boolean(matchedName) && confirmed,
  }
}

function candidateNames(writings: readonly CatalogName[] = [], aliases: readonly string[] = []): CandidateName[] {
  const names = writings.flatMap(({ value, locale, primary }) => {
    const text = value.trim()
    return text ? [{ value: text, locale: locale ?? undefined, primary: primary ?? undefined }] : []
  })
  return [
    ...names,
    ...aliases.filter((value) => !names.some((name) => name.value === value)).map((value) => ({ value })),
  ]
}
