import type { LeftOutFile } from '@shared/types/acquisition'
import type { DownloadRecord } from '../ports'
import { ENDED_STATUSES, requireDownloadUploadsRepo } from './archived-files'
import type { Deps } from './deps'
import { downloadFailedOf } from './download-events'
import { describeFake, fakeAmong } from './fake-films'

// ! End the download on the Worker: the agent's task.failed can be lost on a reconnect.
// ! A refusal is only terminal before anything uploaded, so a refused replay keeps the download retryable.
export async function failDownloadOnRefusal(
  deps: Deps,
  { userId, id }: DownloadRecord,
  leftOut: LeftOutFile[],
): Promise<void> {
  const current = await deps.downloadsRepo.get(userId, id)
  if (!current || ENDED_STATUSES.includes(current.status)) return
  const uploads = await requireDownloadUploadsRepo(deps).listByDownload(id)
  if (uploads.some((upload) => upload.status !== 'canceled')) return
  const fake = fakeAmong(leftOut)
  const refusal = fake ? describeFake(fake) : 'No files in this download match the requested work'
  const failed = await deps.downloadsRepo.update(userId, id, current.updatedAt, {
    status: 'failed',
    error: `${refusal} (/problems/no-matching-files).`,
    downloadBps: 0,
    storageUploadBps: 0,
  })
  if (failed) await deps.events.publish(downloadFailedOf(failed))
}
