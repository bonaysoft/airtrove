import type { AcquisitionKind, VideoAcquisitionKind } from '@server/modules/acquisition'
import type { BookLibraryKind, CatalogKey, LibraryKind, MusicLibraryKind } from '@server/modules/library'
import type { RequestKind as RequestQuotaKind } from '@shared/types/common'
import type { RequestKind, RequestTarget } from './kind'

export { createBookRequestKind, MISSING_FORMAT_SEARCH_MS } from './book'
export { ACTIVE_DOWNLOAD } from './fetch'
export type {
  Found,
  FulfilmentOutcome,
  FulfilmentRun,
  RequestKind,
  RequestKindDeps,
  RequestTarget,
  RequestView,
  SearchOptions,
  SeasonShares,
  WantedSong,
} from './kind'
export { createMusicRequestKind } from './music'
export { createVideoRequestKind, VIDEO_PREVIEW_SAMPLE } from './video'

export interface MediaKind<L extends LibraryKind = LibraryKind, A extends AcquisitionKind = AcquisitionKind> {
  library: L
  acquisition: A
  request: RequestKind
}

export interface MediaKinds {
  video: MediaKind<LibraryKind, VideoAcquisitionKind>
  music: MediaKind<MusicLibraryKind>
  book: MediaKind<BookLibraryKind>
  library: readonly LibraryKind[]
  acquisition: readonly AcquisitionKind[]
  request: readonly RequestKind[]
}

export function kindOfRequest(kinds: readonly RequestKind[], request: { kind: RequestQuotaKind }): RequestKind {
  const kind = kinds.find((candidate) => candidate.requestKinds.includes(request.kind))
  if (!kind) throw new Error(`No media kind is requested as ${request.kind}.`)
  return kind
}

export function requestedItem(
  kinds: readonly RequestKind[],
  target: RequestTarget,
): { kind: RequestKind; key: CatalogKey } | null {
  for (const kind of kinds) {
    const key = kind.requestedItem(target)
    if (key) return { kind, key }
  }
  return null
}
