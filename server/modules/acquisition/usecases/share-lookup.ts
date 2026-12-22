import type { HashSet } from '@server/kernel/domain/hash-set'
import { nameBasedId } from '@server/kernel/domain/name-based-id'
import { defineEvent, type HashOutcomeResult, lookUpHashes } from '@server/modules/platform'
import {
  type ContentDigest,
  type InstantTransferInput,
  type InstantTransferOutcome,
  type LookedUpTransfer,
  type SavedFile,
  type ShareFile,
  type ShareInput,
  type StorageGateway,
  sameAsShare,
  takesLookedUpHashes,
  transferLookedUp,
} from '@server/modules/storage'
import type { Deps } from './deps'

export type LookedUpHashesTried = { lookupId: string; drive: string; result: HashOutcomeResult } & HashSet

export const lookedUpHashesTried = defineEvent<LookedUpHashesTried>('looked-up-hashes.tried')

export const savedFileRejected = defineEvent<SavedFile>('saved-file.rejected')

export type LookedUpCopy = InstantTransferOutcome & { saved?: SavedFile | null }

export interface LookedUpFile {
  lookupId: string
  hashes: HashSet
}

// [spec: downloads/hash-cache/share-looked-up] [spec: downloads/hash-cache/looked-up-once]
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

// [spec: downloads/hash-cache/landing-checked] [spec: downloads/hash-cache/outcome-reported]
export async function copyLookedUp(
  deps: Deps,
  credentialsSecret: string,
  input: Omit<InstantTransferInput, 'digests'> & {
    found: LookedUpFile
    drive: string
    from: { storageId: string; share: ShareInput; file: ShareFile }
  },
): Promise<LookedUpCopy> {
  const { found, drive, from, ...copied } = input
  const transfer = await transferLookedUp(deps, credentialsSecret, {
    ...copied,
    hashes: found.hashes,
    check: sameAsShare(deps, credentialsSecret, from),
  })
  if (transfer.kind === 'refused') return transfer
  await deps.events.publish(
    lookedUpHashesTried({ lookupId: found.lookupId, drive, result: resultOf(transfer), ...transfer.sent }),
  )
  if (transfer.kind === 'hit') {
    const { resultEtag, saved } = transfer
    return { kind: 'hit', objectKey: input.objectKey, resultEtag, saved }
  }
  // [spec: downloads/hash-cache/landing-undone]
  if (transfer.kind === 'landing-failed' && transfer.saved) await deps.events.publish(savedFileRejected(transfer.saved))
  return { kind: 'miss' }
}

function resultOf(transfer: Exclude<LookedUpTransfer, { kind: 'refused' }>): HashOutcomeResult {
  if (transfer.kind !== 'hit') return transfer.kind
  return transfer.landing === 'passed' ? 'landing-passed' : 'hit'
}
