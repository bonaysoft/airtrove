import { ResourceUnavailableError } from '@server/kernel/errors'
import { resolveStorageConfig, type StorageDeps } from '@server/modules/storage'
import type { StorageUsageReport } from '@shared/types/library'
import type { LibraryVideoItems } from '../ports'

type StorageUsageDeps = StorageDeps & { libraryVideoItems: LibraryVideoItems }

export async function storageUsage(deps: StorageUsageDeps, credentialsSecret: string): Promise<StorageUsageReport> {
  if (!deps.storagesRepo) throw new ResourceUnavailableError('Storages repository is not configured.')
  const [storages, usage] = await Promise.all([deps.storagesRepo.listEnabled(), deps.libraryVideoItems.usage()])
  const reports = await Promise.all(
    storages.map(async (storage) => {
      const bytes = usage.storages.find((entry) => entry.storageId === storage.id)
      const quota = await readQuota(deps, credentialsSecret, storage.id, storage.kind)
      const byKind = {
        movie: bytes?.movie ?? 0,
        series: bytes?.series ?? 0,
        music: bytes?.music ?? 0,
        book: bytes?.book ?? 0,
        unidentified: bytes?.unidentified ?? 0,
      }
      const totalBytes = quota?.totalBytes ?? (storage.kind === 's3' ? storage.capacityBytes : null)
      const filedBytes = byKind.movie + byKind.series + byKind.music + byKind.book + byKind.unidentified
      const usedBytes = quota?.usedBytes ?? (totalBytes !== null ? filedBytes : null)
      return {
        storageId: storage.id,
        totalBytes,
        usedBytes,
        ...(quota?.account ? { account: quota.account } : {}),
        byKind,
      }
    }),
  )
  return { storages: reports, library: usage.library }
}

async function readQuota(
  deps: StorageUsageDeps,
  credentialsSecret: string,
  storageId: string,
  kind: keyof NonNullable<StorageUsageDeps['storageGateways']>,
) {
  const gateway = deps.storageGateways?.[kind]
  if (!gateway?.readQuota) return null
  try {
    const { config } = await resolveStorageConfig(deps, credentialsSecret, storageId)
    return await gateway.readQuota(config)
  } catch (error) {
    console.warn(
      JSON.stringify({
        event: 'storage.quota.failed',
        storageId,
        errorClass: error instanceof Error ? error.name : 'UnknownError',
      }),
    )
    return null
  }
}
