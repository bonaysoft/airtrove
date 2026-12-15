import { MetadataBusyError } from '@server/kernel/errors'
import { listLibraryBooks } from '@server/modules/shelf'
import { isChineseLanguage } from '@shared/language'
import type { BookSearchItem } from '@shared/types/metadata'
import { BOOK_DISCOVER_SUBJECTS, type BookDiscover } from '@shared/types/views'
import { discoverBooks, markHeldBooks, readDoubanBookChart } from './book-pages'
import type { Deps } from './deps'

type ShelfRead = Promise<{ results: BookSearchItem[] }>

export async function getBookDiscover(deps: Deps, userId: string, language?: string): Promise<BookDiscover> {
  const paging = { page: 1, pageSize: 24, language }
  const lists: Record<string, ShelfRead> = {
    trending: discoverBooks(deps, { ...paging, mode: 'trending', period: 'weekly' }),
    ...Object.fromEntries(
      BOOK_DISCOVER_SUBJECTS.map((subject) => [
        `subject-${subject}`,
        discoverBooks(deps, { ...paging, mode: 'subject', subject, period: 'weekly' }),
      ]),
    ),
  }
  if (isChineseLanguage(language)) {
    lists['douban-new'] = readDoubanBookChart(deps, { ...paging, list: 'latest' })
    lists['douban-top250'] = readDoubanBookChart(deps, { ...paging, list: 'top250' })
  }
  const [shelves, library] = await Promise.all([
    Promise.all(
      Object.entries(lists).map(async ([key, result]): Promise<[string, BookSearchItem[]]> => {
        try {
          return [key, (await result).results]
        } catch (error) {
          if (error instanceof MetadataBusyError) throw error
          return [key, []]
        }
      }),
    ),
    listLibraryBooks(deps, userId),
  ])
  const heldKeys = new Set(library.map((book) => book.mediaKey))
  return {
    shelves: Object.fromEntries(
      shelves.map(([key, items]) => [key, key.startsWith('douban-') ? markHeldBooks(items, heldKeys) : items]),
    ),
    library,
  }
}
