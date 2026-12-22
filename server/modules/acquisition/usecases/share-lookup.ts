import { nameBasedId } from '@server/kernel/domain/name-based-id'
import { lookUpHashes } from '@server/modules/platform'
import { type ContentDigest, type ShareFile, type StorageGateway, takesLookedUpHashes } from '@server/modules/storage'
import type { Deps } from './deps'
import type { LookedUpFile } from './looked-up-copy'

// [spec: downloads/hash-cache/shares/share-looked-up] [spec: downloads/hash-cache/look-ups/looked-up-once]
export async function lookUpShareFile(
  deps: Deps,
  input: {
    transferId: string
    file: ShareFile
    keys: ReadonlySet<ContentDigest['algorithm']>
    target: StorageGateway
  },
): Promise<LookedUpFile | null> {
  const { file, keys } = input
  const digest = file.digests?.find(({ algorithm }) => keys.has(algorithm))
  if (!digest) return null
  const value = digest.value.toLowerCase()
  const lookupId = await nameBasedId(
    `hash-cache-look-up\n${input.transferId}`,
    [file.path, file.sizeBytes, digest.algorithm, value].join('\n'),
  )
  const answer = await lookUpHashes(deps, lookupId, {
    size: file.sizeBytes,
    hash: { type: digest.algorithm, value },
  })
  return answer && takesLookedUpHashes(input.target, answer.hashes) ? { lookupId, hashes: answer.hashes } : null
}
