import { HOSTED_ATTACHMENT_STATUSES, HOSTED_QUEUE_REASONS } from '@shared/types/platform'
import { calculateJwkThumbprint, exportJWK, generateKeyPair, importJWK, SignJWT } from 'jose'
import { z } from 'zod'
import {
  type Cloud,
  type CloudRefusal,
  CloudRefusedError,
  CloudUnauthorizedError,
  CloudUnavailableError,
  type HostedTaskRef,
  type InstanceKey,
} from '../ports'

const PRODUCT_LINE = 'airtrove'

export const CLOUD_ORIGIN = 'https://cloud.tftt.cc'

const licenseSchema = z.object({
  id: z.string().min(1),
  edition: z.string().min(1),
  status: z.string().min(1),
  entitlements: z.array(z.string()),
  limits: z.record(z.string(), z.number()).default({}),
  refreshAfter: z.string().optional(),
  certificate: z.string().optional(),
  certificateImage: z.object({ url: z.string().url(), sha256: z.string().min(1) }).optional(),
})

const registrationSchema = z.object({ instanceId: z.string().min(1) })

const serviceSchema = z.object({
  key: z.string().min(1),
  endpoint: z.string().url(),
  limits: z.record(z.string(), z.number()).default({}),
})

const httpsUrl = z.string().url()
const linksSchema = z.object({
  manage: httpsUrl,
  editions: z.record(z.string(), httpsUrl).default({}),
  services: z.record(z.string(), httpsUrl).default({}),
})

const syncSchema = z.object({
  instanceId: z.string().min(1),
  account: z
    .object({ id: z.string().min(1), name: z.string() })
    .nullable()
    .default(null),
  services: z
    .array(z.unknown())
    .default([])
    .transform((items) => items.flatMap((item) => serviceSchema.safeParse(item).data ?? [])),
  links: z
    .unknown()
    .optional()
    .transform((value) => linksSchema.safeParse(value).data ?? null),
  license: licenseSchema.nullable(),
  rules: z
    .object({ certificate: z.string().min(1), refreshAfter: z.string().min(1) })
    .nullable()
    .default(null),
})

const claimSchema = z.object({
  userCode: z.string().min(1),
  verificationUri: z.string().url(),
  verificationUriComplete: z.string().url(),
  expiresIn: z.number().int().positive(),
})

const attachmentSchema = z.object({
  attachmentId: z.string().min(1),
  status: z.enum(HOSTED_ATTACHMENT_STATUSES),
  error: z.string().optional(),
  nodes: z.array(z.string().min(1)).optional(),
  nodesWanted: z.number().int().nonnegative().optional(),
})

const taskStateSchema = z.object({
  downloadId: z.string().min(1),
  status: z.enum(['queued', 'starting', 'running', 'paused']),
  reason: z.enum(HOSTED_QUEUE_REASONS).optional(),
})

const REFUSALS: Readonly<Record<CloudRefusal, number>> = {
  'account-required': 403,
  'quota-exhausted': 403,
  'instance-claimed': 409,
}

export function createCloud(origin: string, fetchImpl: typeof fetch = (input, init) => fetch(input, init)): Cloud {
  async function send(key: InstanceKey, method: 'POST' | 'DELETE', url: string, body?: unknown): Promise<unknown> {
    const headers = new Headers({
      Accept: 'application/json',
      DPoP: await signInstanceProof(key.privateJwk, method, url),
    })
    if (body !== undefined) headers.set('Content-Type', 'application/json')
    let response: Response
    try {
      response = await fetchImpl(url, {
        method,
        headers,
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      })
    } catch (cause) {
      throw new CloudUnavailableError(`The cloud could not be reached at ${url}.`, { cause })
    }
    const json = await response.json().catch(() => null)
    if (response.status === 401) {
      throw new CloudUnauthorizedError(problemDetail(json) ?? 'The cloud does not know the instance key.')
    }
    const refusal = (Object.keys(REFUSALS) as CloudRefusal[]).find(
      (reason) => reason === problemCode(json) && REFUSALS[reason] === response.status,
    )
    if (refusal) throw new CloudRefusedError(refusal, problemDetail(json) ?? 'The cloud refused the request.')
    if (!response.ok) {
      throw new CloudUnavailableError(
        `The cloud answered ${response.status} at ${url}: ${problemDetail(json) ?? response.statusText}`,
      )
    }
    return json
  }

  return {
    async generateKey() {
      const { privateKey } = await generateKeyPair('EdDSA', { crv: 'Ed25519', extractable: true })
      const privateJwk = await exportJWK(privateKey)
      return { privateJwk, thumbprint: await calculateJwkThumbprint(publicJwk(privateJwk)) }
    },

    async register(key, { instanceUrl, version }) {
      const json = await send(key, 'POST', `${origin}/v1/instances`, {
        productLine: PRODUCT_LINE,
        instanceUrl,
        version,
      })
      return parse(registrationSchema, json, 'registration')
    },

    async claim(key) {
      return parse(claimSchema, await send(key, 'POST', `${origin}/v1/instances/claims`, {}), 'claim')
    },

    async sync(key, input) {
      return parse(syncSchema, await send(key, 'POST', `${origin}/v1/license/sync`, input), 'license sync')
    },

    async fetchCertificateImage(key, url, etag) {
      const headers = new Headers({
        Accept: 'image/svg+xml',
        DPoP: await signInstanceProof(key.privateJwk, 'GET', url),
      })
      if (etag) headers.set('If-None-Match', `"${etag}"`)
      let response: Response
      try {
        response = await fetchImpl(url, { method: 'GET', headers })
      } catch (cause) {
        throw new CloudUnavailableError(`The cloud could not be reached at ${url}.`, { cause })
      }
      if (response.status === 304) return { status: 'not-modified' }
      if (response.status === 401) {
        throw new CloudUnauthorizedError('The cloud rejected the instance key for the certificate image.')
      }
      if (!response.ok) {
        throw new CloudUnavailableError(`The cloud answered ${response.status} at ${url}: ${response.statusText}`)
      }
      const svg = await response.text()
      const rawEtag = response.headers.get('ETag')
      const sha256 = rawEtag ? rawEtag.replace(/^W\//u, '').replace(/^"|"$/gu, '') || null : null
      return { status: 'ok', svg, sha256 }
    },

    async attach(key, serviceEndpoint, input) {
      const json = await send(key, 'POST', `${serviceEndpoint.replace(/\/+$/u, '')}/attachments`, input)
      return parse(attachmentSchema, json, 'attachment')
    },

    async submitTask(key, task) {
      const json = await send(key, 'POST', tasksUrl(task), { downloadId: task.downloadId, class: task.class })
      return parse(taskStateSchema, json, 'task')
    },

    async resumeTask(key, task) {
      const json = await send(key, 'POST', `${tasksUrl(task)}/${encodeURIComponent(task.downloadId)}/resume`, {})
      return parse(taskStateSchema, json, 'task')
    },

    async withdrawTask(key, task) {
      await send(key, 'DELETE', `${tasksUrl(task)}/${encodeURIComponent(task.downloadId)}`)
    },
  }
}

function tasksUrl(task: HostedTaskRef): string {
  return `${task.serviceEndpoint.replace(/\/+$/u, '')}/attachments/${encodeURIComponent(task.attachmentId)}/tasks`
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

function publicJwk(privateJwk: JsonWebKey) {
  return { kty: 'OKP', crv: 'Ed25519', x: privateJwk.x as string }
}

function parse<T>(schema: z.ZodType<T>, json: unknown, what: string): T {
  const parsed = schema.safeParse(json)
  if (!parsed.success) throw new CloudUnavailableError(`the cloud's ${what} response is not as expected.`)
  return parsed.data
}

function problemCode(json: unknown): string | undefined {
  if (!json || typeof json !== 'object') return undefined
  const { type } = json as { type?: unknown }
  return typeof type === 'string' ? type.split('/').at(-1) : undefined
}

function problemDetail(json: unknown): string | undefined {
  if (!json || typeof json !== 'object') return undefined
  const { detail, title } = json as { detail?: unknown; title?: unknown }
  if (typeof detail === 'string' && detail) return detail
  return typeof title === 'string' && title ? title : undefined
}
