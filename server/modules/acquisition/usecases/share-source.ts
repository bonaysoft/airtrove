import { ResourceConflictError, ResourceNotFoundError } from '@server/kernel/errors'
import { requireStorageGateway, resolveStorageConfig, type StoredFileRequest } from '@server/modules/storage'
import type { DownloadRecord } from '../ports'
import type { Deps } from './deps'

export class ShareDownloadUnavailableError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options)
    this.name = 'ShareDownloadUnavailableError'
  }
}

const SOURCE_STATUSES = new Set(['submitting', 'submitted', 'running', 'resuming', 'paused'])

// [spec: requests/share-downloads]
export async function openShareDownloadSource(
  deps: Deps,
  credentialsSecret: string,
  downloadId: string,
  input: { range?: string; method: 'GET' | 'HEAD' },
): Promise<Response> {
  const download = await requireShareDownload(deps, downloadId)
  const source = download.spec.shareSource
  if (!source) throw new ResourceNotFoundError('Download not found.')

  const { config } = await resolveStorageConfig(deps, credentialsSecret, source.storageId).catch((error) => {
    if (error instanceof ResourceNotFoundError) throw new ShareDownloadUnavailableError('The share storage is gone.')
    throw error
  })
  const gateway = requireStorageGateway(deps, config.kind)
  if (!gateway.createShareDownloadRequest) {
    throw new ShareDownloadUnavailableError(`A ${config.kind} storage cannot read share files.`)
  }
  let request: StoredFileRequest
  try {
    request = await gateway.createShareDownloadRequest(config, {
      url: source.shareUrl,
      ...(source.passcode ? { passcode: source.passcode } : {}),
      file: source.file,
    })
  } catch (error) {
    if (error instanceof ShareDownloadUnavailableError) throw error
    throw new ShareDownloadUnavailableError('The share could not be read.', { cause: error })
  }
  return deps.storedFileProxy.fetch(request, { method: input.method, range: input.range })
}

async function requireShareDownload(deps: Deps, downloadId: string): Promise<DownloadRecord> {
  const download = await deps.downloadsRepo.findById(downloadId)
  if (!download) throw new ResourceNotFoundError('Download not found.')
  if (download.spec.sourceType !== 'http' || !download.spec.shareSource) {
    throw new ResourceNotFoundError('Download not found.')
  }
  if (!SOURCE_STATUSES.has(download.status)) {
    throw new ResourceConflictError('The download no longer needs its source.')
  }
  return download
}
