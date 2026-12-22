import { calculateJwkThumbprint, compactVerify, decodeProtectedHeader, importJWK } from 'jose'

export interface FakeHash {
  type: string
  value: string | string[]
}

export interface FakeHashReport {
  reportId: string
  accountId: string
  nodeThumbprint: string
  size: number
  hashes: FakeHash[]
  torrentFile?: { infoHash: string; path: string }
}

export interface FakeLookUp {
  lookupId: string
  accountId: string
  key: string
  outcomes: Map<string, { result: string; hashes: FakeHash[] }>
}

interface Reporter {
  instanceId: string
  accountId: string | null
  nodeThumbprint: string
}

interface HashCacheOptions {
  endpoint: string
  clock: () => number
  problem: (status: number, type: string, detail: string) => Response
}

const STARTING_HITS = 20
const PERMIT_SECONDS = 3600
const HASH_TYPES = ['md5', 'sha1', 'sha256', 'gcid', 'prefixMd5', 'prefixSha1', 'part4mMd5', 'part10mMd5']

export async function sha256Base64url(text: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text))
  return btoa(String.fromCharCode(...new Uint8Array(digest)))
    .replaceAll('+', '-')
    .replaceAll('/', '_')
    .replace(/=+$/u, '')
}

export function createFakeHashCache({ endpoint, clock, problem }: HashCacheOptions) {
  const reports = new Map<string, FakeHashReport>()
  const lookUps = new Map<string, FakeLookUp>()
  const silent = new Set<string>()
  let unavailable = false

  async function readPermit(permit: string, nodeThumbprint: string) {
    try {
      const header = decodeProtectedHeader(permit)
      if (header.typ !== 'hash-cache-permit+jwt' || header.alg !== 'EdDSA' || !header.jwk) return null
      const { payload } = await compactVerify(permit, await importJWK(header.jwk, 'EdDSA'))
      const claims = JSON.parse(new TextDecoder().decode(payload)) as {
        iss: string
        aud: string
        iat: number
        exp: number
        cnf: { jkt: string }
      }
      const now = clock() / 1000
      const lasts = claims.exp > now && claims.iat <= now + 60 && claims.exp - claims.iat <= PERMIT_SECONDS
      if (claims.aud !== endpoint || !lasts || claims.cnf.jkt !== nodeThumbprint) return null
      const { kty, crv, x } = header.jwk
      return { instanceId: claims.iss, signerThumbprint: await calculateJwkThumbprint({ kty, crv, x }) }
    } catch {
      return null
    }
  }

  async function report(request: Request, { instanceId, accountId, nodeThumbprint }: Reporter): Promise<Response> {
    if (unavailable) return problem(503, 'service-unavailable', 'The hash cache is not configured here.')
    if (!accountId) return problem(403, 'account-required', 'The instance does not belong to an account.')
    if (silent.has(instanceId)) return problem(403, 'reporting-off', 'This instance does not report.')
    const reportId = new URL(request.url).pathname.split('/').at(-1) as string
    const body = (await request.json()) as Pick<FakeHashReport, 'size' | 'hashes' | 'torrentFile'>
    if (!(body.size > 0) || body.hashes?.map(({ type }) => type).join() !== HASH_TYPES.join()) {
      return problem(422, 'validation-error', 'A report has every type once.')
    }
    const known = reports.has(reportId)
    reports.set(reportId, { reportId, accountId, nodeThumbprint, ...body })
    return Response.json(
      { reportId, isVerified: false, earning: { hits: 0, status: 'pending' } },
      { status: known ? 200 : 201 },
    )
  }

  const hitsLeft = (accountId: string) =>
    STARTING_HITS - [...lookUps.values()].filter((lookUp) => lookUp.accountId === accountId).length

  function recordOf(key: string) {
    return [...reports.values()].find(
      ({ size, hashes, torrentFile }) =>
        key === JSON.stringify({ torrentFile }) || hashes.some((hash) => key === JSON.stringify({ size, hash })),
    )
  }

  async function lookUp(request: Request, accountId: string, lookupId: string): Promise<Response> {
    const key = JSON.stringify(await request.json())
    const paid = lookUps.get(lookupId)
    if (paid && paid.key !== key) return problem(422, 'lookup-id-reused', 'This id already answered another key.')
    if (!paid && hitsLeft(accountId) === 0) return problem(403, 'quota-exhausted', 'The account has no hits left.')
    const record = recordOf(key)
    if (!record) return Response.json({ lookupId, result: 'miss', hitsLeft: hitsLeft(accountId) })
    if (!paid) lookUps.set(lookupId, { lookupId, accountId, key, outcomes: new Map() })
    return Response.json(
      {
        lookupId,
        result: 'hit',
        hitsLeft: hitsLeft(accountId),
        size: record.size,
        hashes: record.hashes.map((hash) => ({ ...hash, trust: 'reported', hitDrives: [], missedDrives: [] })),
        ...(key.startsWith('{"torrentFile"') && { torrentFile: { accountCount: 1 } }),
      },
      { status: paid ? 200 : 201 },
    )
  }

  async function putOutcome(request: Request, accountId: string, lookupId: string, drive: string): Promise<Response> {
    const lookUp = lookUps.get(lookupId)
    if (lookUp?.accountId !== accountId) return problem(404, 'lookup-not-found', 'No look-up with this id hit.')
    const { result, hashes } = (await request.json()) as { result: string; hashes: FakeHash[] }
    const answered = recordOf(lookUp.key)?.hashes.map((hash) => JSON.stringify(hash)) ?? []
    if (!hashes.length || hashes.some((hash) => !answered.includes(JSON.stringify(hash))))
      return problem(422, 'hash-not-in-answer', 'A hash sent to the drive is not one the look-up answered.')
    const known = lookUp.outcomes.has(drive)
    lookUp.outcomes.set(drive, { result, hashes })
    return Response.json(
      { lookupId, drive, result, earning: { hits: 0, status: 'none' } },
      { status: known ? 200 : 201 },
    )
  }

  async function handle(request: Request, instanceId: string, accountId: string | null): Promise<Response> {
    if (unavailable) return problem(503, 'service-unavailable', 'The hash cache is not configured here.')
    if (!accountId) return problem(403, 'account-required', 'The instance does not belong to an account.')
    const path = new URL(request.url).pathname
    const [, lookupId, drive] = path.match(/^\/v1\/hash-cache\/lookups\/([^/]+)(?:\/outcomes\/([^/]+))?$/u) ?? []
    if (lookupId && request.method === 'PUT') {
      if (silent.has(instanceId)) return problem(403, 'reporting-off', 'This instance does not report.')
      return drive ? putOutcome(request, accountId, lookupId, drive) : lookUp(request, accountId, lookupId)
    }
    if (path !== '/v1/hash-cache/settings') {
      return problem(404, 'not-found', 'The fake hash cache does not serve this.')
    }
    if (request.method === 'PATCH') {
      if (request.headers.get('Content-Type') !== 'application/merge-patch+json')
        return problem(415, 'unsupported-media-type', 'PATCH requires application/merge-patch+json.')
      const { isReporting } = (await request.json()) as { isReporting: boolean }
      if (isReporting) silent.delete(instanceId)
      else silent.add(instanceId)
    }
    return Response.json({ isReporting: !silent.has(instanceId), hitsLeft: hitsLeft(accountId) })
  }

  return {
    readPermit,
    report,
    handle,
    reports,
    lookUps,
    setUnavailable(value: boolean) {
      unavailable = value
    },
    isReporting: (instanceId: string) => !silent.has(instanceId),
  }
}
