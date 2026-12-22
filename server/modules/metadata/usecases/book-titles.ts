import type { BookDetails } from '@shared/types/metadata'
import { otherBookTitles } from '../domain/book-titles'
import { getBook } from './books'

const HAN = /\p{Script=Han}/u

export async function readOtherBookTitles(deps: Parameters<typeof getBook>[0], book: BookDetails) {
  const titles = otherBookTitles(book)
  if (!titles) return null
  if ((titles.language !== 'chi' && titles.language !== 'zho') || titles.native.length > 0) return titles
  const localized = await getBook(deps, book.mediaKey, 'zh').catch(() => null)
  const title = localized?.title.trim()
  if (!title || !HAN.test(title)) return titles
  const withLocalized = otherBookTitles({ ...book, originalTitle: title })
  if (!withLocalized || withLocalized.native.length === 0) return titles
  return { ...titles, native: withLocalized.native }
}
