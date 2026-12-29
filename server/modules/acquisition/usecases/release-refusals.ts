import { stripShareLinkPasscode } from '@server/modules/storage'
import { isShareRelease, releaseMagnet } from '@shared/fulfilment-rules'
import type { IndexerSearchItem, ReleaseRefusalReason } from '@shared/types/acquisition'
import type { DownloadRecord } from '../ports'
import type { Deps } from './deps'
import { HTTP_RELEASE_REF_PREFIX } from './download-streams'
import { fakeAmong } from './fake-films'

const REFUSAL_LASTS_MS = 7 * 24 * 3_600_000
const SOURCE_REFUSED = /\bhttp source returned (?:403|404|409|451)\b/
const TORRENT_STALLED = /\btorrent stalled\b/
const BTIH = /xt=urn:btih:([0-9a-f]{40})/i

export function releaseKey(release: IndexerSearchItem): string {
  if (isShareRelease(release) && release.downloadUrl) return stripShareLinkPasscode(release.downloadUrl).url
  return releaseMagnet(release)?.infoHash ?? release.id
}

function releaseKeyOfDownload({ infoHash, resourceRef, spec }: DownloadRecord): string | null {
  if (infoHash) return infoHash.toLowerCase()
  if (resourceRef.startsWith(HTTP_RELEASE_REF_PREFIX)) return resourceRef.slice(HTTP_RELEASE_REF_PREFIX.length)
  const hash = BTIH.exec(spec.uri ?? '')?.[1] ?? BTIH.exec(resourceRef)?.[1]
  return hash ? hash.toLowerCase() : null
}

// [spec: indexing/releases/http-release-refused] [spec: indexing/releases/stalled-release-passed-over]
export function refusalReasonOf(error: string | null): ReleaseRefusalReason | null {
  if (error === null) return null
  if (error.includes('/problems/no-matching-files')) return 'no-matching-files'
  if (SOURCE_REFUSED.test(error)) return 'source-refused'
  return TORRENT_STALLED.test(error) ? 'torrent-stalled' : null
}

// [spec: indexing/releases/refused-video-release-passed-over] [spec: indexing/releases/refusal-expires]
// [spec: indexing/releases/fake-release-passed-over]
export async function rememberRefusedRelease(deps: Deps, failed: { downloadId: string }): Promise<void> {
  const download = await deps.downloadsRepo.findById(failed.downloadId)
  if (download?.status !== 'failed') return
  const reason = refusalReasonOf(download.error)
  const releaseKey = releaseKeyOfDownload(download)
  if (!reason || !releaseKey) return
  const { resourceKey: mediaKey, requestId } = download
  const fake = fakeAmong(download.leftOutFiles)
  if (fake) return rememberFake(deps, { mediaKey, releaseKey, fake })
  if (!requestId) return
  await deps.releaseRefusalsRepo.record({
    releaseKey,
    mediaKey,
    requestId,
    reason,
    fake: null,
    expiresAt: Date.parse(download.updatedAt) + REFUSAL_LASTS_MS,
  })
}

export async function rememberFake(
  deps: Pick<Deps, 'releaseRefusalsRepo'>,
  release: { mediaKey: string; releaseKey: string; fake: NonNullable<ReturnType<typeof fakeAmong>> },
): Promise<void> {
  await deps.releaseRefusalsRepo.record({
    ...release,
    requestId: null,
    reason: 'far-shorter-than-film',
    expiresAt: null,
  })
}

// [spec: downloads/tasks/archive/fake-film-stored-anyway]
export async function forgetFake(deps: Pick<Deps, 'releaseRefusalsRepo'>, download: DownloadRecord): Promise<void> {
  const releaseKey = releaseKeyOfDownload(download)
  if (releaseKey) await deps.releaseRefusalsRepo.forgetFake({ mediaKey: download.resourceKey, releaseKey })
}
