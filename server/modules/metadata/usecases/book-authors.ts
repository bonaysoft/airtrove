import { isLegacyBookAuthorId } from '@shared/book-address'
import { isAirMetaId } from '@shared/media-key'
import type { BookAuthorDetails } from '@shared/types/metadata'
import { BookProviderError } from '../ports'
import { bookImage, readBookPage, readComposedBook } from './books'
import type { Deps } from './deps'

function authorId(id: string): string {
  if (isAirMetaId(id)) return id
  if (!isLegacyBookAuthorId(id)) throw new BookProviderError('Unsupported book author', 400)
  return id.replace(/^douban-/, 'douban:')
}

const authorPath = (id: string) => `authors/${encodeURIComponent(authorId(id))}`

export async function getBookAuthor(deps: Deps, id: string, language?: string): Promise<BookAuthorDetails> {
  const author = await readComposedBook(
    deps,
    authorPath(id),
    new URLSearchParams(language ? { lang: language } : {}),
    'author',
  )
  const bio = author.biography
  return {
    ...author,
    id: author.airmetaId,
    photoUrl: bookImage(author.photoUrl),
    biography: bio
      ? {
          text: bio.summary,
          url: bio.url,
          source: bio.url.includes('wikipedia.org')
            ? 'wikipedia'
            : bio.url.includes('douban.com')
              ? 'doubanbook'
              : 'openlibrary',
        }
      : null,
  }
}

export function listBookAuthorWorks(deps: Deps, id: string, page: number, pageSize: number, sort = 'popular') {
  return readBookPage(deps, `${authorPath(id)}/works`, page, Math.min(pageSize, 50), {
    orderBy: sort === 'newest' ? 'firstPublishYear desc' : 'popularity desc',
  })
}
