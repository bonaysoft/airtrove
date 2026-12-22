import type { HashSet, HashType } from '@server/kernel/domain/hash-set'
import { reuseDigests } from './digests'

type Algorithm = Exclude<HashType, 'part4mMd5' | 'part10mMd5'> | 'partMd5'

interface RequestedDigests {
  algorithms: readonly Algorithm[]
  confirmOnly?: readonly Algorithm[]
  partSizeBytes?: number
}

type OfferedHashes = Pick<HashSet, Exclude<Algorithm, 'partMd5'>> & { partMd5?: string[]; partSizeBytes?: number }

const MiB = 1024 * 1024
const PART_HASHES: Partial<Record<number, 'part4mMd5' | 'part10mMd5'>> = {
  [4 * MiB]: 'part4mMd5',
  [10 * MiB]: 'part10mMd5',
}

function hashTypes(request: RequestedDigests): HashType[] | null {
  const parts = request.partSizeBytes === undefined ? undefined : PART_HASHES[request.partSizeBytes]
  const types: HashType[] = []
  for (const algorithm of reuseDigests(request)) {
    const type = algorithm === 'partMd5' ? parts : algorithm
    if (!type) return null
    types.push(type)
  }
  return types
}

// [spec: downloads/hash-cache/shares/share-looked-up]
export function driveHashes(request: RequestedDigests, hashes: HashSet): OfferedHashes | null {
  const types = hashTypes(request)
  if (!types || types.some((type) => !hashes[type]?.length)) return null
  const { md5, sha1, sha256, gcid, prefixMd5, prefixSha1 } = pickHashes(hashes, types)
  const parts = types.find((type) => type === 'part4mMd5' || type === 'part10mMd5')
  return {
    md5,
    sha1,
    sha256,
    gcid,
    prefixMd5,
    prefixSha1,
    ...(parts && { partMd5: hashes[parts], partSizeBytes: request.partSizeBytes }),
  }
}

export function pickHashes(hashes: HashSet, types: readonly HashType[]): HashSet {
  return Object.fromEntries(types.flatMap((type) => (hashes[type] ? [[type, hashes[type]]] : [])))
}
