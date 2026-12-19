import type { Env } from '@server/env'
import { ResourceUnavailableError } from '@server/kernel/errors'
import { resolveStorageConfig, type ShareFile } from '@server/modules/storage'
import { isShareRelease } from '@shared/fulfilment-rules'
import type { IndexerSearchItem } from '@shared/types/acquisition'
import type { StorageKind } from '@shared/types/storage'
import type { DownloadRecord } from '../ports'
import type { DownloadedFile } from './archive'
import { planArchive } from './archive'
import type { Deps } from './deps'
import { startStreamingDownload } from './download-streams'
import { archiveSubject } from './kinds'
import { ShareDownloadUnavailableError } from './share-source'

export interface StartShareDownloadInput {
  requestId: string
  requestedByUserId: string
  indexerId: string | null
  mediaKey: string
  release: IndexerSearchItem
  fileAs?: { mediaKey: string; songKey: string }
  category?: string
  attempt: string
}

// [spec: requests/share-downloads]
export async function startShareDownload(
  deps: Deps,
  env: Env,
  input: StartShareDownloadInput,
): Promise<DownloadRecord> {
  const { release } = input
  const provider = release.provider as StorageKind | undefined
  const shareUrl = release.downloadUrl
  if (!isShareRelease(release) || !provider || !shareUrl) {
    throw new ShareDownloadUnavailableError('The release is not a readable share.')
  }
  const gateway = deps.storageGateways?.[provider]
  if (!gateway?.listShareFiles || !gateway?.createShareDownloadRequest) {
    throw new ShareDownloadUnavailableError(`A ${provider} storage cannot read share files.`)
  }
  const sourceStorage = await pickSourceStorage(deps, provider)
  if (!sourceStorage) {
    throw new ShareDownloadUnavailableError(`No ${provider} storage is connected to read this share.`)
  }
  const { config } = await resolveStorageConfig(deps, env.connectorCredentialsSecret, sourceStorage.id)
  const passcode = release.passcode ?? null

  let files: ShareFile[]
  try {
    files = await gateway.listShareFiles(config, { url: shareUrl, ...(passcode ? { passcode } : {}) })
  } catch (error) {
    throw new ShareDownloadUnavailableError('The share could not be read.', { cause: error })
  }

  const work = await archiveSubject(
    deps.mediaKinds.acquisition,
    deps,
    { id: input.requestId, resourceKey: input.mediaKey, spec: { title: release.title } },
    config.options.directories,
  )
  const downloaded: DownloadedFile[] = files.map((file, fileIdx) => ({
    path: file.path,
    sizeBytes: file.sizeBytes,
    fileIdx,
  }))
  const { placements } = planArchive(downloaded, work, config.options.directories)
  const main = placements[0]
  if (!main) throw new ShareDownloadUnavailableError('No files in this share match the requested work.')
  const sourceFile = files.find((file) => file.path === main.sourcePath)
  if (!sourceFile) throw new ShareDownloadUnavailableError('The share no longer lists the file to download.')

  return startStreamingDownload(
    deps,
    env,
    { userId: input.requestedByUserId, isAdmin: false },
    `request:${input.requestId}:${input.attempt}`,
    {
      shareSource: {
        storageId: sourceStorage.id,
        shareUrl,
        passcode,
        releaseId: release.id,
        file: sourceFile,
      },
      title: release.title,
      mediaKey: input.fileAs?.mediaKey ?? input.mediaKey,
      ...(input.fileAs ? { songKey: input.fileAs.songKey } : {}),
      requestId: input.requestId,
      forUserId: input.requestedByUserId,
      indexerId: input.indexerId,
      ...(input.category ? { category: input.category } : {}),
    },
  )
}

async function pickSourceStorage(deps: Deps, kind: StorageKind) {
  if (!deps.storagesRepo) throw new ResourceUnavailableError('Storage repository is not configured.')
  const enabled = await deps.storagesRepo.listEnabled()
  return enabled.find((storage) => storage.kind === kind) ?? null
}
