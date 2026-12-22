import type { HashSet } from '@server/kernel/domain/hash-set'
import { driveHashes, pickHashes } from '../domain/looked-up-hashes'
import type { ContentDigest, StorageConfig, StorageGateway } from '../ports'
import { offerDigests } from './instant-transfer'
import { checkLanding, type LandingCheck, type LandingDeps, landedRanges } from './landing-check'
import { resolveStorageConfig } from './storages'
import { requireStorageGateway, storedFileAccess } from './stored-files'

// [spec: downloads/hash-cache/share-keys]
export function shareLookupKeys(source: StorageGateway): ReadonlySet<ContentDigest['algorithm']> {
  return new Set([...(source.shareDigests ?? []), ...(source.lookupDigests ?? [])])
}

// [spec: downloads/hash-cache/share-looked-up]
export function copiesLookedUpShares(source: StorageGateway | undefined, target: StorageGateway | undefined): boolean {
  return Boolean(source?.listShareFiles && shareLookupKeys(source).size > 0 && target?.lookedUpHashes)
}

export function takesLookedUpHashes(gateway: StorageGateway, hashes: HashSet): boolean {
  return gateway.digests !== undefined && driveHashes(gateway.digests, hashes) !== null
}

export type LookedUpTransfer =
  | { kind: 'hit'; landing: 'passed' | 'unread'; resultEtag: string | null; sent: HashSet }
  | { kind: 'landing-failed'; sent: HashSet }
  | { kind: 'miss'; sent: HashSet }
  | { kind: 'refused' }

export interface LookedUpTransferInput {
  storageId: string
  objectKey: string
  fileName: string
  contentType?: string | null
  sizeBytes: number
  hashes: HashSet
  check: LandingCheck
}

// [spec: downloads/hash-cache/landing-undone]
export async function transferLookedUp(
  deps: LandingDeps,
  credentialsSecret: string,
  input: LookedUpTransferInput,
): Promise<LookedUpTransfer> {
  const { config } = await resolveStorageConfig(deps, credentialsSecret, input.storageId)
  const gateway = requireStorageGateway(deps, config.kind)
  const types = gateway.lookedUpHashes?.(config)
  const digests = gateway.digests && driveHashes(gateway.digests, input.hashes)
  if (!types || !digests) return { kind: 'refused' }
  const sent = pickHashes(input.hashes, types)

  let existing: string | null
  try {
    existing = await gateway.locateUpload(config, input.objectKey)
  } catch {
    return { kind: 'refused' }
  }
  const offer = await offerDigests(gateway, config, input, digests)
  if (offer.kind === 'refused') return offer
  if (offer.kind === 'miss') return { kind: 'miss', sent }

  const read = landedRanges(deps, () => storedFileAccess(gateway, config, input.objectKey), input.sizeBytes)
  const landing = await checkLanding(input.check, read, input.sizeBytes)
  if (landing !== 'failed') return { kind: 'hit', landing, resultEtag: offer.resultEtag, sent }
  if (existing === null) await removeLanded(gateway, config, { objectKey: input.objectKey, fileId: offer.fileId })
  return { kind: 'landing-failed', sent }
}

async function removeLanded(
  gateway: StorageGateway,
  config: StorageConfig,
  file: { objectKey: string; fileId: string },
): Promise<void> {
  try {
    if (!gateway.removeFile) throw new Error(`A ${config.kind} storage cannot remove a file.`)
    await gateway.removeFile(config, file)
  } catch (error) {
    console.error(
      JSON.stringify({ event: 'hash_cache.landing.not_removed', storageKind: config.kind, message: String(error) }),
    )
  }
}
