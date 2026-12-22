import type { HashSet } from '@server/kernel/domain/hash-set'
import { driveHashes, pickHashes } from '../domain/looked-up-hashes'
import type {
  ContentDigest,
  CreateMultipartUploadInput,
  FileToRemove,
  ReadRange,
  StorageConfig,
  StorageDeps,
  StorageGateway,
} from '../ports'
import { offerContent } from './instant-transfer'
import { checkLanding, type LandingCheck, type LandingDeps, landedRanges } from './landing-check'
import { resolveStorageConfig } from './storages'
import { requireStorageGateway, storedFileAccess } from './stored-files'
import { withinLimit } from './time-limit'

const PROOF_LIMIT_MS = 10_000

// [spec: downloads/hash-cache/shares/share-keys]
export function shareLookupKeys(source: StorageGateway): ReadonlySet<ContentDigest['algorithm']> {
  return new Set([...(source.shareDigests ?? []), ...(source.lookupDigests ?? [])])
}

// [spec: downloads/hash-cache/shares/share-looked-up]
export function copiesLookedUpShares(source: StorageGateway | undefined, target: StorageGateway | undefined): boolean {
  if (!source?.listShareFiles || shareLookupKeys(source).size === 0 || !target?.lookedUpHashes) return false
  return !target.proveContent || source.readShareRanges !== undefined
}

export function takesLookedUpHashes(gateway: StorageGateway, hashes: HashSet): boolean {
  if (gateway.proveContent) return hashes.sha1 !== undefined
  return gateway.digests !== undefined && driveHashes(gateway.digests, hashes) !== null
}

export type SavedFile = { storageId: string; objectKey: string; fileId: string }

export type LookedUpTransfer =
  | {
      kind: 'hit'
      landing: 'passed' | 'unread'
      resultEtag: string | null
      saved: SavedFile | null
      sent: HashSet
    }
  | { kind: 'landing-failed'; saved: SavedFile | null; sent: HashSet }
  | { kind: 'miss'; sent: HashSet }
  | { kind: 'refused' }

export interface LookedUpTransferInput {
  storageId: string
  objectKey: string
  fileName: string
  contentType?: string | null
  sizeBytes: number
  hashes: HashSet
  readSource: ReadRange
  check: LandingCheck
  beforeSaving?: () => Promise<boolean>
}

export async function transferLookedUp(
  deps: LandingDeps,
  credentialsSecret: string,
  input: LookedUpTransferInput,
): Promise<LookedUpTransfer> {
  const { config } = await resolveStorageConfig(deps, credentialsSecret, input.storageId)
  const gateway = requireStorageGateway(deps, config.kind)
  const types = gateway.lookedUpHashes?.(config)
  if (!types || !takesLookedUpHashes(gateway, input.hashes)) return { kind: 'refused' }
  const sent = pickHashes(input.hashes, types)

  let existing: string | null
  try {
    existing = await gateway.locateUpload(config, input.objectKey)
  } catch {
    return { kind: 'refused' }
  }
  const mustBeNew = input.beforeSaving !== undefined || gateway.proveContent !== undefined
  if (mustBeNew && existing !== null) return { kind: 'refused' }
  const evidence = await evidenceOf(gateway, config, input)
  if (!evidence || (input.beforeSaving && !(await input.beforeSaving()))) return { kind: 'refused' }
  const offer = await offerContent(gateway, config, input, evidence)
  if (offer.kind === 'refused') return offer
  if (offer.kind === 'miss') return { kind: 'miss', sent }

  const read = landedRanges(deps, () => storedFileAccess(gateway, config, input.objectKey), input.sizeBytes)
  const landing = await checkLanding(input.check, read, input.sizeBytes)
  const { storageId, objectKey } = input
  const saved = existing === null ? { storageId, objectKey, fileId: offer.fileId } : null
  if (landing === 'failed') return { kind: 'landing-failed', saved, sent }
  return { kind: 'hit', landing, resultEtag: offer.resultEtag, saved, sent }
}

// [spec: downloads/hash-cache/look-ups/spot-check-answered]
async function evidenceOf(
  gateway: StorageGateway,
  config: StorageConfig,
  { hashes, sizeBytes, readSource }: LookedUpTransferInput,
): Promise<Pick<CreateMultipartUploadInput, 'digests' | 'contentHash'> | null> {
  const { sha1 } = hashes
  if (!gateway.proveContent) {
    const digests = gateway.digests && driveHashes(gateway.digests, hashes)
    return digests ? { digests } : null
  }
  if (!sha1) return null
  try {
    const contentHash = await withinLimit(
      PROOF_LIMIT_MS,
      null,
      async (signal) => (await gateway.proveContent?.(config, { sizeBytes, sha1, read: readSource, signal })) ?? null,
    )
    if (!contentHash) warnUnproved('The source could not be read in time.')
    return contentHash && { contentHash }
  } catch (error) {
    warnUnproved(error instanceof Error ? error.name : 'UnknownError')
    return null
  }
}

function warnUnproved(reason: string): void {
  console.warn(JSON.stringify({ event: 'hash_cache.proof.unread', reason }))
}

// [spec: downloads/hash-cache/look-ups/landing-undone]
export async function removeSavedFile(
  deps: StorageDeps,
  credentialsSecret: string,
  { storageId, ...file }: { storageId: string } & FileToRemove,
): Promise<void> {
  const { config } = await resolveStorageConfig(deps, credentialsSecret, storageId)
  const gateway = requireStorageGateway(deps, config.kind)
  if (!gateway.removeFile) throw new Error(`A ${config.kind} storage cannot remove a file.`)
  await gateway.removeFile(config, file)
}
