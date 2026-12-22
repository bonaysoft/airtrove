import { importJWK, SignJWT } from 'jose'
import { CloudUnavailableError, type InstanceKey } from '../ports'

export interface CloudRequestOptions {
  body?: unknown
  contentType?: string
  timeoutMs?: number
}

export async function requestCloud(
  fetchImpl: typeof fetch,
  key: InstanceKey,
  method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE',
  url: string,
  { body, contentType = 'application/json', timeoutMs }: CloudRequestOptions = {},
): Promise<{ response: Response; json: unknown }> {
  const headers = new Headers({
    Accept: 'application/json',
    DPoP: await signInstanceProof(key.privateJwk, method, url),
  })
  if (body !== undefined) headers.set('Content-Type', contentType)
  let response: Response
  try {
    response = await fetchImpl(url, {
      method,
      headers,
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      ...(timeoutMs === undefined ? {} : { signal: AbortSignal.timeout(timeoutMs) }),
    })
  } catch (cause) {
    throw new CloudUnavailableError(`The cloud could not be reached at ${url}.`, { cause })
  }
  return { response, json: await response.json().catch(() => null) }
}

export async function signInstanceProof(privateJwk: JsonWebKey, method: string, url: URL | string): Promise<string> {
  const target = url instanceof URL ? url : URL.parse(url)
  if (!target) throw new CloudUnavailableError(`The proof URL is invalid: ${String(url)}`)
  const { origin, pathname } = target
  return new SignJWT({ htm: method.toUpperCase(), htu: origin + pathname, jti: crypto.randomUUID() })
    .setProtectedHeader({ typ: 'dpop+jwt', alg: 'EdDSA', jwk: publicJwk(privateJwk) })
    .setIssuedAt()
    .sign(await importJWK(privateJwk, 'EdDSA'))
}

export function publicJwk(privateJwk: JsonWebKey) {
  return { kty: 'OKP', crv: 'Ed25519', x: privateJwk.x as string }
}

export function problemCode(json: unknown): string | undefined {
  if (!json || typeof json !== 'object') return undefined
  const { type } = json as { type?: unknown }
  return typeof type === 'string' ? type.split('/').at(-1) : undefined
}

export function problemDetail(json: unknown): string | undefined {
  if (!json || typeof json !== 'object') return undefined
  const { detail, title } = json as { detail?: unknown; title?: unknown }
  if (typeof detail === 'string' && detail) return detail
  return typeof title === 'string' && title ? title : undefined
}
