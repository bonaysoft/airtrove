import type { StorageDeps, StorageRecord } from '../ports'
import { normalizeCredentials, type StoredCredentials } from './storages'

// [spec: downloads/hash-cache/shares/sign-in-without-look-ups]
export async function storageTakesLookedUpHashes(
  deps: Pick<StorageDeps, 'storageGateways' | 'secretSealer'>,
  record: StorageRecord,
): Promise<boolean> {
  const gateway = deps.storageGateways?.[record.kind]
  if (!gateway?.lookedUpHashes) return false
  if (!gateway.signInTakesLookedUpHashes) return true
  try {
    if (!deps.secretSealer) return false
    const payload = await deps.secretSealer.open(record.credentialsEncrypted)
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return false
    const credentials = normalizeCredentials(record.kind, payload as StoredCredentials)
    return gateway.signInTakesLookedUpHashes(credentials)
  } catch {
    return false
  }
}
