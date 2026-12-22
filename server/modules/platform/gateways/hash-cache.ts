import type { HashSet } from '@server/kernel/domain/hash-set'
import { importJWK, SignJWT } from 'jose'
import { z } from 'zod'
import {
  CloudUnavailableError,
  type HashAnswer,
  type HashCache,
  HashCacheRefusedError,
  type InstanceKey,
} from '../ports'
import { type CloudRequestOptions, problemCode, problemDetail, publicJwk, requestCloud } from './cloud-request'

const TIMEOUT_MS = 10_000
const LOOK_UP_TIMEOUT_MS = 5000
const PERMIT_SECONDS = 3600

const settingsSchema = z.object({
  isReporting: z.boolean(),
  hitsLeft: z.number().int().nonnegative(),
  earningSuspendedUntil: z.string().optional(),
})

const md5 = z.string().regex(/^[\da-f]{32}$/u)
const sha1 = z.string().regex(/^[\da-f]{40}$/u)
const parts = z.array(md5).min(1)
const hashSet = z.object({
  md5,
  sha1,
  sha256: z.string().regex(/^[\da-f]{64}$/u),
  gcid: sha1,
  prefixMd5: md5,
  prefixSha1: sha1,
  part4mMd5: parts,
  part10mMd5: parts,
}) satisfies z.ZodType<Required<HashSet>>
const answerSchema = z.discriminatedUnion('result', [
  z.object({ result: z.literal('miss') }),
  z.object({
    result: z.literal('hit'),
    size: z.number().int().positive(),
    hashes: z
      .array(z.object({ type: z.string(), value: z.unknown() }))
      .transform((hashes) => Object.fromEntries(hashes.map(({ type, value }) => [type, value])))
      .pipe(hashSet.partial()),
  }),
])

export function createHashCache(fetchImpl: typeof fetch): HashCache {
  async function send<T>(
    key: InstanceKey,
    method: 'GET' | 'PATCH' | 'PUT',
    url: string,
    schema: z.ZodType<T>,
    options: CloudRequestOptions = {},
  ): Promise<T> {
    const { response, json } = await requestCloud(fetchImpl, key, method, url, { timeoutMs: TIMEOUT_MS, ...options })
    if (response.status >= 400 && response.status < 500 && response.status !== 429) {
      const reason = problemCode(json) ?? `http-${response.status}`
      throw new HashCacheRefusedError(reason, problemDetail(json) ?? 'The hash cache refused the request.')
    }
    const parsed = schema.safeParse(json)
    if (!response.ok || !parsed.success)
      throw new CloudUnavailableError(`The hash cache answered ${response.status} at ${url}: ${problemDetail(json)}`)
    return parsed.data
  }

  return {
    async lookUp(key, endpoint, lookupId, hashKey): Promise<HashAnswer | null> {
      const answer = await send(key, 'PUT', `${endpoint}/lookups/${lookupId}`, answerSchema, {
        body: hashKey,
        timeoutMs: LOOK_UP_TIMEOUT_MS,
      })
      return answer.result === 'hit' ? { size: answer.size, hashes: answer.hashes } : null
    },
    async putOutcome(key, endpoint, { lookupId, drive, result, hashes }) {
      await send(key, 'PUT', `${endpoint}/lookups/${lookupId}/outcomes/${drive}`, z.unknown(), {
        body: { result, hashes: Object.entries(hashes).map(([type, value]) => ({ type, value })) },
      })
    },
    readSettings: (key, endpoint) => send(key, 'GET', `${endpoint}/settings`, settingsSchema),
    saveSettings: (key, endpoint, settings) =>
      send(key, 'PATCH', `${endpoint}/settings`, settingsSchema, {
        body: settings,
        contentType: 'application/merge-patch+json',
      }),
    async signPermit(key, { endpoint, instanceId, nodeThumbprint, now }) {
      const issuedAt = Math.floor(now / 1000)
      const permit = await new SignJWT({ cnf: { jkt: nodeThumbprint } })
        .setProtectedHeader({ typ: 'hash-cache-permit+jwt', alg: 'EdDSA', jwk: publicJwk(key.privateJwk) })
        .setIssuer(instanceId)
        .setAudience(endpoint)
        .setIssuedAt(issuedAt)
        .setExpirationTime(issuedAt + PERMIT_SECONDS)
        .sign(await importJWK(key.privateJwk, 'EdDSA'))
      return { permit, expiresIn: PERMIT_SECONDS }
    },
  }
}
