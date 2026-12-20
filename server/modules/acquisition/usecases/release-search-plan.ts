import { ResourceConflictError } from '@server/kernel/errors'
import { readMusicRecording } from '@server/modules/metadata'
import { airMetaIdOf, parseTmdbMediaKey } from '@shared/media-key'
import type { DownloadSearchTarget } from '@shared/types/acquisition'
import type { Deps } from './deps'
import type { SearchPlan } from './kinds'
import { songSearchPlan, wantedRecording } from './kinds/music'

export interface ReleaseSearchWork {
  mediaKey: string
  target?: DownloadSearchTarget
  seasonNumber: number | null
}

// [spec: requests/manual-search-same-plan]
export async function releaseSearchPlan(deps: Deps, work: ReleaseSearchWork): Promise<SearchPlan> {
  if (airMetaIdOf(work.mediaKey, 'song')) {
    const plan = songSearchPlan(wantedRecording(work.mediaKey, await readMusicRecording(deps, work.mediaKey)))
    if (!plan) throw new ResourceConflictError('The song is on no album, so nothing it finds could be filed.')
    return plan
  }
  const id = parseTmdbMediaKey(work.mediaKey) ? 'video' : work.target === 'music' ? 'music' : 'book'
  const library = deps.mediaKinds.library.find((candidate) => candidate.id === id)
  const kind = deps.mediaKinds.acquisition.find((candidate) => candidate.id === id)
  if (!library || !kind) throw new Error(`No acquisition kind searches ${work.mediaKey}.`)
  if (id === 'video') await library.itemOf(deps, work.mediaKey)
  return kind.searchPlan(
    deps,
    { mediaKey: work.mediaKey, seasonNumber: work.seasonNumber },
    { bookFormat: work.target === 'audiobook' ? 'audiobook' : 'ebook' },
  )
}
