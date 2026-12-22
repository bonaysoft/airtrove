import { isBookMediaKey } from '@shared/book-address'
import { parseDownloadResourceType } from '@shared/download-metadata'
import { airMetaIdOf, isCanonicalAirMetaId } from '@shared/media-key'
import { withoutNationalityMark } from '@shared/media-names'
import type { BookFormat } from '@shared/types/library'
import type { BookDetails } from '@shared/types/metadata'
import { normalizeMatchName, readIsbn } from '@tftt/airfin-core'
import { isBookChapter, isEbookFile, placeBookFile, scannedBookFormat } from '../../domain/book-file'
import { bookKey } from '../../domain/item-keys'
import { fileNameOf, foldersBelow, readNamedTitle, stripLeadingDirectory } from '../../domain/scan-path'
import type { CatalogCard, CatalogNode, FilePlacement } from '../../ports'
import { bookAuthorNames, rankScanBooks, unambiguousMatch } from '../named-scan-candidates'
import { scanCandidates } from '../scan-candidates'
import { audiobookChapterGroup, readBookPath } from '../storage-layout'
import type { FileSource, LibraryKind, LibraryKindDeps, LibraryKindReads } from './kind'

type Deps = LibraryKindDeps

export interface BookLibraryKind extends LibraryKind {
  read(deps: Deps, mediaKey: string): Promise<BookDetails>
}

export function downloadBookFormat(category: string | null | undefined): BookFormat {
  return parseDownloadResourceType(category) === 'audiobook' ? 'audiobook' : 'ebook'
}

export function isBookDetailsUsable(
  details: Pick<BookDetails, 'degraded' | 'degradedSources' | 'source' | 'title'>,
): boolean {
  if (!details.degraded) return true
  if (details.title.trim() === '') return false
  if (details.source?.provider === 'doubanbook') return true
  return (
    details.source?.provider === 'openlibrary' &&
    details.degradedSources !== undefined &&
    details.degradedSources.length > 0 &&
    !details.degradedSources.includes('openlibrary')
  )
}

export function createBookLibraryKind(reads: Pick<LibraryKindReads, 'book'>): BookLibraryKind {
  async function bookNode(
    deps: Deps,
    mediaKey: string,
    format: BookFormat,
    details?: BookDetails,
    card?: CatalogCard,
  ): Promise<CatalogNode> {
    const requested = bookKey(mediaKey, format)
    if (!requested) throw new Error(`Not a book key: ${mediaKey}`)
    if (!details && (await deps.libraryCatalog.knows(requested))) return { key: requested }
    if (card && isCanonicalAirMetaId(airMetaIdOf(mediaKey, 'book') ?? '')) return { key: requested, card }
    const book = details ?? (await reads.book(deps, mediaKey))
    const key = bookKey(book.mediaKey, format)
    if (!key) throw new Error(`Invalid AirMeta book: ${book.mediaKey}`)
    return { key, card: bookCard(book), fresh: true }
  }

  const placeBook = async (
    deps: Deps,
    mediaKey: string,
    format: BookFormat,
    path: string,
    fromRelease = false,
  ): Promise<FilePlacement | null> => {
    const key = bookKey(mediaKey, format)
    if (!key || !placeBookFile(path, format)) return null
    let details: BookDetails | undefined
    if (fromRelease) {
      const isbn = readIsbn(path)
      const id = await deps.libraryCatalog.find(key)
      const stored = id ? (await deps.libraryCatalog.views([id])).get(id) : null
      if (!isbn && stored?.mediaKey && namesDownloadedBook(path, stored.title, stored.creators)) {
        const storedKey = bookKey(stored.mediaKey, format)
        if (storedKey) return { collection: 'books', items: [{ key: storedKey }] }
      }
      details = await reads.book(deps, mediaKey)
      if (isbn && !details.isbnCandidates.includes(isbn)) return null
      const authors = bookAuthorNames(details)
      const aliases = [
        ...details.aliases,
        ...(details.names ?? []).map(({ value }) => value),
        details.originalTitle ?? '',
      ]
      if (!isBookDetailsUsable(details) || !namesDownloadedBook(path, details.title, authors, aliases)) return null
    }
    const node = await bookNode(deps, mediaKey, format, details)
    return { collection: 'books', items: [node] }
  }

  return {
    id: 'book',

    owns({ mediaKey }) {
      return isBookMediaKey(mediaKey)
    },

    async locate(deps, source) {
      if (source.from === 'download') {
        const { file } = source
        if (fileNameOf(file.objectKey) !== file.fileName) return null
        return placeBook(deps, file.mediaKey, downloadBookFormat(file.category), file.objectKey, true)
      }
      const format = scannedBookFormat(source.path)
      if (!format) return null
      if (source.from === 'match') {
        if (source.sibling && !isBookChapter(source.path)) return null
        return source.match.kind === 'book' ? placeBook(deps, source.match.mediaKey, format, source.path) : null
      }
      if (source.collectionType !== 'books') return null
      const mediaKey = await identifyScannedBook(deps, source)
      return mediaKey ? placeBook(deps, mediaKey, format, source.path) : null
    },

    itemKey(mediaKey, format = 'ebook') {
      return bookKey(mediaKey, format)
    },

    async itemOf(deps, mediaKey, { format = 'ebook', card } = {}) {
      const node = await bookNode(deps, mediaKey, format, undefined, card)
      return (await deps.libraryCatalog.describe({ collection: 'books', items: [node] })).at(-1) as string
    },

    async refresh(deps, item) {
      const details = await reads.book(deps, item.mediaKey)
      const own = bookKey(details.mediaKey, item.key.type === 'AudioBook' ? 'audiobook' : 'ebook')
      const filed = item.key.type !== 'Season' && item.key.type !== 'Episode' ? item.key : null
      const externalIds =
        own && own.type !== 'Season' && own.type !== 'Episode' && own.externalId !== filed?.externalId
          ? [{ provider: own.provider, externalId: own.externalId }]
          : []
      await deps.libraryCatalog.refreshCard(item.key, { ...bookCard(details), externalIds })
    },

    read(deps, mediaKey) {
      return reads.book(deps, mediaKey)
    },
  }
}

function namesDownloadedBook(path: string, title: string, authors: string[], aliases: string[] = []): boolean {
  const chapters = audiobookChapterGroup(path, '')
  if (chapters && !isBookChapter(path)) return false
  const guess = readBookPath(path, '')
  const author = foldersBelow(path, '').at(chapters ? -2 : -1)
  const credits = authors.map((name) => normalizeMatchName(withoutNationalityMark(name))).filter(Boolean)
  if (!author || !credits.includes(normalizeMatchName(author))) return false
  if (guess.creator && !credits.includes(normalizeMatchName(guess.creator))) return false
  const wanted = normalizeMatchName(guess.title)
  return !!wanted && [title, ...aliases].some((name) => normalizeMatchName(name) === wanted)
}

async function identifyScannedBook(deps: Deps, source: Extract<FileSource, { from: 'scan' }>): Promise<string | null> {
  if (audiobookChapterGroup(source.path, source.root, source.directories) && !isBookChapter(source.path)) return null
  const guess = deps.scannedFiles.read('books', source.path, source.root, source.directories)
  if (!guess) return null
  const found = await scanCandidates(deps, { ...source, guess }, source.memo)
  const best = unambiguousMatch(guess, found)
  if (best?.kind !== 'book') return null
  if (best.reason === 'isbn' && normalizeMatchName(guess.title) && !rankScanBooks(guess, [best.book])[0]?.best)
    return null
  if (isEbookFile(source.path)) {
    const folders = foldersBelow(source.path, source.root)
    const shelf = stripLeadingDirectory(folders, [source.directories?.ebook, 'Ebooks', 'Books', '电子书', '图书'])
    if (shelf && folders.length > 0) {
      const authors = bookAuthorNames(best.book)
      if (!authors.some((author) => normalizeMatchName(author) === normalizeMatchName(folders[0]!))) return null
      const titles = [best.book.title, ...best.book.aliases, ...(best.book.names ?? []).map(({ value }) => value)]
      const names = titles.map(normalizeMatchName).filter(Boolean)
      if (folders.slice(1).some((folder) => !names.includes(normalizeMatchName(readNamedTitle(folder).title))))
        return null
    }
  }
  return best.book.mediaKey
}

export function bookCard(details: BookDetails): CatalogCard {
  return {
    title: details.title,
    ...(details.firstPublishYear ? { year: details.firstPublishYear } : {}),
    details: {
      ...(details.description ? { overview: details.description } : {}),
      genres: details.subjects ?? [],
      creators: details.authors,
      ...(details.authorRefs ? { authorRefs: details.authorRefs.map(({ id, name }) => ({ id, name })) } : {}),
      ...(details.coverUrl ? { posterPath: details.coverUrl } : {}),
    },
  }
}
