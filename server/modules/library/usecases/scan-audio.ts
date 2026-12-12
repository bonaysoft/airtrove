import { readAudioEvidence, type StorageConfig, type StoredFile } from '@server/modules/storage'
import type { StorageScanDeps } from './files'

export function scanAudio(deps: StorageScanDeps, config: StorageConfig, kind: string, file: StoredFile) {
  const gateway = deps.storageGateways?.[config.kind]
  return kind === 'music' && gateway ? { audioEvidence: () => readAudioEvidence(gateway, config, file) } : {}
}
