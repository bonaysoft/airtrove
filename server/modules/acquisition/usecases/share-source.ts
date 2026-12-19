import { ResourceConflictError, ResourceNotFoundError } from '@server/kernel/errors'
import { requireStorageGateway, resolveStorageConfig, type StoredFileRequest } from '@server/modules/storage'
import type { DownloadRecord } from '../ports'
import type { Deps } from './deps'
import { InvalidShareSourceTokenError, verifyShareSourceToken } from './share-source-token'

export class ShareDownloadUnavailableError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options)
    this.name = 'ShareDownloadUnavailableError'
  }
}

const SOURCE_STATUSES = new Set(['submitting', 'submitted', 'running', 'resuming', 'paused'])

export interface ShareSourceSecrets {
  tokenSecret: string
  credentialsSecret: string
}

// [spec: requests/share-downloads]
export async function openShareDownloadSource(
  deps: Deps,
  secrets: ShareSourceSecrets,
  downloadId: string,
  input: { range?: string; method: 'GET' | 'HEAD'; token: string },
): Promise<Response> {
  const claims = await verifyShareSourceToken(secrets.tokenSecret, input.token)
  if (claims.downloadId !== downloadId) throw new InvalidShareSourceTokenError()
  const download = await requireShareDownload(deps, claims, downloadId)
  const source = download.spec.shareSource
  if (!source) throw new ResourceNotFoundError('Download not found.')

  const { config } = await resolveStorageConfig(deps, secrets.credentialsSecret, source.storageId).catch(
    (error: unknown) => {
      if (error instanceof ResourceNotFoundError) throw new ShareDownloadUnavailableError('The share storage is gone.')
      throw error
    },
  )
  const gateway = requireStorageGateway(deps, config.kind)
  if (!gateway.createShareDownloadRequest) {
    throw new ShareDownloadUnavailableError(`A ${config.kind} storage cannot read share files.`)
  }
  let request: StoredFileRequest
  try {
    request = await gateway.createShareDownloadRequest(config, {
      url: source.shareUrl,
      ...(source.passcode ? { passcode: source.passcode } : {}),
      file: { id: claims.fileId, path: claims.filePath, sizeBytes: claims.fileSizeBytes },
    })
  } catch (error) {
    if (error instanceof ShareDownloadUnavailableError) throw error
    throw new ShareDownloadUnavailableError('The share could not be read.', { cause: error })
  }
  return deps.storedFileProxy.fetch(request, { method: input.method, range: input.range })
}

async function requireShareDownload(
  deps: Deps,
  claims: { downloaderId: string; fileId: string; filePath: string; fileSizeBytes: number },
  downloadId: string,
): Promise<DownloadRecord> {
  const download = await deps.downloadsRepo.findById(downloadId)
  if (!download) throw new ResourceNotFoundError('Download not found.')
  if (download.spec.sourceType !== 'http' || !download.spec.shareSource) {
    throw new ResourceNotFoundError('Download not found.')
  }
  const file = download.spec.shareSource.files.find(
    (candidate) =>
      candidate.id === claims.fileId &&
      candidate.path === claims.filePath &&
      candidate.sizeBytes === claims.fileSizeBytes,
  )
  if (
    download.downloaderId !== claims.downloaderId ||
    !file ||
    file.id !== claims.fileId ||
    file.path !== claims.filePath ||
    file.sizeBytes !== claims.fileSizeBytes
  ) {
    throw new InvalidShareSourceTokenError()
  }
  if (!SOURCE_STATUSES.has(download.status)) {
    throw new ResourceConflictError('The download no longer needs its source.')
  }
  return download
}
