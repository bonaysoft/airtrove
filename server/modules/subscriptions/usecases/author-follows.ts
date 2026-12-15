import { listBookAuthorWorks } from '@server/modules/metadata'
import type { BookSearchItem } from '@shared/types/metadata'
import type { SubscriptionScope } from '@shared/types/subscriptions'
import type { Deps } from './deps'

const PAGE_SIZE = 50
const PAGES = { new: 2, all: 5 } as const

export async function readAuthorWorks(
  deps: Deps,
  authorId: string,
  scope: SubscriptionScope,
): Promise<BookSearchItem[] | null> {
  const works: BookSearchItem[] = []
  for (let page = 1; page <= PAGES[scope]; page += 1) {
    const result = await listBookAuthorWorks(deps, authorId, page, PAGE_SIZE, 'newest')
    works.push(...result.results)
    if (page >= result.totalPages) break
  }
  return works
}
