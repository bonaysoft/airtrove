import type { HashSet } from '@server/kernel/domain/hash-set'
import { defineEvent, type HashOutcomeResult } from '@server/modules/platform'
import {
  type InstantTransferInput,
  type InstantTransferOutcome,
  type LandingCheck,
  type LookedUpTransfer,
  type ReadRange,
  type SavedFile,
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

// [spec: downloads/hash-cache/look-ups/landing-checked] [spec: downloads/hash-cache/look-ups/outcome-reported]
export async function copyLookedUp(
  deps: Deps,
  credentialsSecret: string,
  input: Omit<InstantTransferInput, 'digests'> & {
    found: LookedUpFile
    drive: string
    readSource: ReadRange
    check: LandingCheck
    beforeSaving?: () => Promise<boolean>
  },
): Promise<LookedUpCopy> {
  const { found, drive, ...copied } = input
  const transfer = await transferLookedUp(deps, credentialsSecret, {
    ...copied,
    hashes: found.hashes,
  })
  if (transfer.kind === 'refused') return transfer
  await deps.events.publish(
    lookedUpHashesTried({ lookupId: found.lookupId, drive, result: resultOf(transfer), ...transfer.sent }),
  )
  if (transfer.kind === 'hit') {
    const { resultEtag, saved } = transfer
    return { kind: 'hit', objectKey: input.objectKey, resultEtag, saved }
  }
  // [spec: downloads/hash-cache/look-ups/landing-undone]
  if (transfer.kind === 'landing-failed' && transfer.saved) await deps.events.publish(savedFileRejected(transfer.saved))
  return { kind: 'miss' }
}

function resultOf(transfer: Exclude<LookedUpTransfer, { kind: 'refused' }>): HashOutcomeResult {
  if (transfer.kind !== 'hit') return transfer.kind
  return transfer.landing === 'passed' ? 'landing-passed' : 'hit'
}
