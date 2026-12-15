import { NoArchivableFilesError } from '@server/kernel/errors'
import { type BookLibraryKind, bookCard, bookKey, downloadBookFormat } from '@server/modules/library'
import { creditNames } from '@server/modules/metadata'
import type { ReleaseSubject } from '@shared/fulfilment-rules'
import { uniqueStrings } from '@shared/indexer-search'
import { bookWork } from './book-archive'
import type { AcquisitionKind } from './kind'

export function createBookAcquisitionKind(library: BookLibraryKind): AcquisitionKind {
  return {
    id: 'book',

    async archiveSubject(deps, download) {
      if (!library.owns({ mediaKey: download.resourceKey })) return null
      const format = downloadBookFormat(download.spec.category)
      const book = await library.read(deps, download.resourceKey).catch(() => null)
      const author = book?.authors[0]?.trim()
      if (!book || book.degraded || !book.title.trim() || !author || /^unknown author$/iu.test(author))
        throw new NoArchivableFilesError()
      const key = bookKey(download.resourceKey, format)
      if (key) {
        await deps.libraryCatalog
          .describe({ collection: 'books', items: [{ key, card: bookCard(book), fresh: true }] })
          .catch(() => undefined)
      }
      return bookWork({
        format,
        title: book.title,
        author,
        year: book.firstPublishYear,
        titles: uniqueStrings([
          book.title,
          book.originalTitle,
          ...(book.aliases ?? []),
          ...(book.names ?? []).map((n) => n.value),
        ]),
        creators: uniqueStrings([...book.authors, ...creditNames(book.authorRefs ?? [])]),
        releaseTitle: download.spec.title ?? '',
      })
    },

    async searchPlan(deps, work, { bookFormat }) {
      const book = await library.read(deps, work.mediaKey)
      const query = [book.title, book.authors[0]].filter(Boolean).join(' ')
      const subject: ReleaseSubject = {
        titles: uniqueStrings([
          book.title,
          book.originalTitle,
          ...book.aliases,
          ...(book.names ?? []).map(({ value }) => value),
        ]),
        creators: uniqueStrings([...book.authors, ...creditNames(book.authorRefs ?? [])]),
        year: book.firstPublishYear ? String(book.firstPublishYear) : null,
        imdbId: null,
        tmdbId: null,
      }
      const display = {
        title: book.title,
        year: book.firstPublishYear ? String(book.firstPublishYear) : null,
        imageUrl: book.coverUrl,
      }
      if (bookFormat === 'audiobook') {
        return {
          display,
          mediaKind: 'book',
          target: { kind: 'book', bookFormat: 'audiobook', subject },
          inputs: [
            { query, searchType: 'search', categories: [3030] },
            { query: `${query} audiobook`, searchType: 'search' },
          ],
          unreleased: false,
        }
      }
      return {
        display,
        mediaKind: 'book',
        target: { kind: 'book', bookFormat: 'ebook', subject },
        inputs: [
          { query, searchType: 'booksearch', categories: [7000, 7020] },
          { query, searchType: 'booksearch' },
        ],
        unreleased: false,
      }
    },
  }
}
