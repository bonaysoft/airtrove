import { compactVerify, decodeProtectedHeader, importJWK } from 'jose'
import { describe, expect, it } from 'vitest'
import { createFakeCloud } from '../../../../scripts/fake-cloud/cloud'
import { CloudUnavailableError, HashCacheRefusedError } from '../ports'
import { createCloud } from './cloud'
import { createHashCache } from './hash-cache'

const ORIGIN = 'https://cloud.test'
const ENDPOINT = `${ORIGIN}/v1/hash-cache`
const NOW = Date.UTC(2026, 11, 22, 8, 0, 0, 900)

async function setup() {
  const fake = createFakeCloud({ origin: ORIGIN, hasHashCache: true })
  const cloud = createCloud(ORIGIN, async (input, init) => fake.handle(new Request(input, init)))
  const key = await cloud.generateKey()
  const { instanceId } = await cloud.register(key, { instanceUrl: 'https://app.test', version: '1.0.0' })
  return { fake, cloud, key, instanceId }
}

async function answering(response: () => Response | Promise<Response>) {
  const { key } = await setup()
  const cache = createHashCache(async () => response())
  return () => cache.readSettings(key, ENDPOINT)
}

const problem = (status: number, code: string) =>
  Response.json(
    { type: `https://cloud.test/problems/${code}`, title: code, detail: `Refused: ${code}` },
    { status, headers: { 'Content-Type': 'application/problem+json' } },
  )

describe('The hash cache gateway', () => {
  it('signs a permit for one node with the instance key [spec: downloads/hash-cache/permit-names-node]', async () => {
    const { cloud, key } = await setup()
    const { permit, expiresIn } = await cloud.hashCache.signPermit(key, {
      endpoint: ENDPOINT,
      instanceId: 'ins_1',
      nodeThumbprint: 'node-key',
      now: NOW,
    })
    expect(expiresIn).toBe(3600)
    const header = decodeProtectedHeader(permit)
    expect(header).toEqual({
      typ: 'hash-cache-permit+jwt',
      alg: 'EdDSA',
      jwk: { kty: 'OKP', crv: 'Ed25519', x: key.privateJwk.x },
    })
    const { payload } = await compactVerify(permit, await importJWK(header.jwk ?? {}, 'EdDSA'))
    const iat = Date.UTC(2026, 11, 22, 8) / 1000
    expect(JSON.parse(new TextDecoder().decode(payload))).toEqual({
      iss: 'ins_1',
      aud: ENDPOINT,
      iat,
      exp: iat + 3600,
      cnf: { jkt: 'node-key' },
    })
  })

  it('reads and changes the setting the cloud keeps', async () => {
    const { fake, cloud, key, instanceId } = await setup()
    fake.connect(instanceId, { id: 'acc_1', name: 'Saltbo' })
    const { hashCache } = cloud
    expect(await hashCache.readSettings(key, ENDPOINT)).toEqual({ isReporting: true, hitsLeft: 20 })
    expect(await hashCache.saveSettings(key, ENDPOINT, { isReporting: false })).toEqual({
      isReporting: false,
      hitsLeft: 20,
    })
    expect(await hashCache.readSettings(key, ENDPOINT)).toMatchObject({ isReporting: false })
  })

  it.each([
    [401, 'invalid-dpop-proof'],
    [403, 'account-required'],
    [422, 'validation-error'],
  ])('names the refusal %i %s', async (status, code) => {
    const refused = (await answering(() => problem(status, code)))()
    await expect(refused).rejects.toBeInstanceOf(HashCacheRefusedError)
    await expect(refused).rejects.toMatchObject({ reason: code, message: `Refused: ${code}` })
  })

  it('names a refusal without a problem document by its status', async () => {
    const refused = (await answering(() => new Response('nope', { status: 403 })))()
    await expect(refused).rejects.toMatchObject({ reason: 'http-403' })
  })

  it.each([
    ['is not configured', () => problem(503, 'service-unavailable')],
    ['asks to slow down', () => problem(429, 'too-many-requests')],
    ['cannot be reached', () => Promise.reject(new TypeError('offline'))],
    ['answers something else', () => Response.json({ hello: 'world' })],
  ])('counts as unavailable when it %s', async (_case, response) => {
    await expect((await answering(response))()).rejects.toBeInstanceOf(CloudUnavailableError)
  })
})
