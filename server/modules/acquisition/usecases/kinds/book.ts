import { NoArchivableFilesError } from '@server/kernel/errors'
import {
  type BookLibraryKind,
  bookCard,
  bookKey,
  downloadBookFormat,
  isBookDetailsUsable,
} from '@server/modules/library'
import { creditNames } from '@server/modules/metadata'
import type { ReleaseSubject } from '@shared/fulfilment-rules'
import { withoutNationalityMark } from '@shared/media-names'
import { otherNameQueries, writtenVariants } from '@shared/release-names'
import type { BookDetails } from '@shared/types/metadata'
import { bookWork } from './book-archive'
import type { AcquisitionKind } from './kind'

export function createBookAcquisitionKind(library: BookLibraryKind): AcquisitionKind {
  return {
    id: 'book',

    async archiveSubject(deps, subject) {
      if (!library.owns({ mediaKey: subject.resourceKey })) return null
      const format = downloadBookFormat(subject.spec.category)
      const book = await library.read(deps, subject.resourceKey).catch(() => null)
      const author = withoutNationalityMark(book?.authors[0]?.trim() ?? '')
      if (!book || !isBookDetailsUsable(book) || !book.title.trim() || !author || /^unknown author$/iu.test(author))
        throw new NoArchivableFilesError()
      const key = bookKey(subject.resourceKey, format)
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
        ...bookNames(book),
        releaseTitle: subject.spec.title ?? '',
      })
    },

    async searchPlan(deps, work, { bookFormat }) {
      const book = await library.read(deps, work.mediaKey)
      const author = book.authors[0] ? withoutNationalityMark(book.authors[0]) : null
      const query = [book.title, author].filter(Boolean).join(' ')
      const subject: ReleaseSubject = {
        ...bookNames(book),
        year: book.firstPublishYear ? String(book.firstPublishYear) : null,
        imdbId: null,
        tmdbId: null,
      }
      const others = otherNameQueries({
        title: book.title,
        creator: author,
        titleNames: [
          ...(book.originalTitle ? [{ value: book.originalTitle }] : []),
          ...(book.aliases ?? []).map((value) => ({ value })),
          ...(book.names ?? []),
        ],
        creatorNames: book.authorRefs?.[0]?.names ?? [],
        order: 'title-creator',
      })
      const isbn = book.isbnCandidates?.find((value) => /^97[89]\d{10}$/.test(value))
      const identity = { title: book.title, ...(author ? { author } : {}), ...(isbn ? { isbn } : {}) }
      const display = {
        title: book.title,
        year: book.firstPublishYear ? String(book.firstPublishYear) : null,
        imageUrl: book.coverUrl,
      }
      if (bookFormat === 'audiobook') {
        return {
          display,
          target: { kind: 'book', bookFormat: 'audiobook', subject },
          inputs: [
            ...[query, ...others].map((text) => ({
              query: text,
              ...identity,
              names: subject.titles,
              ...(text === query ? {} : { alternateName: true }),
              searchType: 'search' as const,
              categories: [3030],
              intent: { kind: 'audiobook' as const },
            })),
            { query: `${query} audiobook`, searchType: 'search', broadFallback: true },
          ],
          unreleased: false,
        }
      }
      return {
        display,
        target: { kind: 'book', bookFormat: 'ebook', subject },
        inputs: [
          ...[query, ...others].map((text) => ({
            query: text,
            ...identity,
            names: subject.titles,
            ...(text === query ? {} : { alternateName: true }),
            searchType: 'booksearch' as const,
            categories: [7000, 7020],
            intent: { kind: 'ebook' as const },
          })),
          { query, searchType: 'booksearch', broadFallback: true },
        ],
        unreleased: false,
      }
    },
  }
}

function bookNames(book: BookDetails): { titles: string[]; creators: string[] } {
  return {
    titles: writtenVariants([
      book.title,
      book.originalTitle,
      ...(book.aliases ?? []),
      ...(book.names ?? []).map(({ value }) => value),
    ]),
    creators: writtenVariants([...book.authors, ...creditNames(book.authorRefs ?? [])].map(withoutNationalityMark)),
  }
}
