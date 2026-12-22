import type { Viewer } from '@server/modules/acquisition'
import { correctableFilmMatches } from '@server/modules/subscriptions'
import type { TitleAvailability } from '@shared/types/views'
import { type AvailabilityLinks, getTitleAvailability } from './availability'
import type { Deps } from './deps'

export async function getTitleAvailabilityWithMatches(
  deps: Deps,
  viewer: Viewer,
  mediaKeys: readonly string[],
  links: AvailabilityLinks,
): Promise<TitleAvailability[]> {
  const [items, matches] = await Promise.all([
    getTitleAvailability(deps, viewer, mediaKeys, links),
    correctableFilmMatches(deps, viewer, mediaKeys),
  ])
  return items.map((item) => {
    const filmMatches = matches.get(item.mediaKey)
    return filmMatches?.length ? { ...item, filmMatches } : item
  })
}
