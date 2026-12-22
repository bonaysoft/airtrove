import { importJWK, SignJWT } from 'jose'
import { z } from 'zod'
import { CloudUnavailableError, type HashCache, HashCacheRefusedError, type InstanceKey } from '../ports'
import { type CloudRequestOptions, problemCode, problemDetail, publicJwk, requestCloud } from './cloud-request'

const TIMEOUT_MS = 10_000
const PERMIT_SECONDS = 3600

const settingsSchema = z.object({
  isReporting: z.boolean(),
  hitsLeft: z.number().int().nonnegative(),
  earningSuspendedUntil: z.string().optional(),
})

export function createHashCache(fetchImpl: typeof fetch): HashCache {
  async function send<T>(
    key: InstanceKey,
    method: 'GET' | 'PATCH',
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
