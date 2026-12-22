import { describe, expect, it } from 'vitest'
import { createFakeCloud, FREE_HOSTED_LIMITS } from '../../../../scripts/fake-cloud/cloud'
import { CloudRefusedError, CloudUnauthorizedError, CloudUnavailableError } from '../ports'
import { CLOUD_ORIGIN, createCloud } from './cloud'

const ORIGIN = 'https://cloud.test'
const INPUT = { instanceUrl: 'https://app.test', version: '1.0.0' }
const ACCOUNT = { id: 'acc_1', name: 'Saltbo' }

function setup() {
  const fake = createFakeCloud({ origin: ORIGIN })
  const cloud = createCloud(ORIGIN, async (input, init) => fake.handle(new Request(input, init)))
  return { fake, cloud }
}

describe('The cloud gateway', () => {
  it('registers anonymously, claims an account, syncs its services and license, then attaches with the instance key alone', async () => {
    const { fake, cloud } = setup()
    const key = await cloud.generateKey()
    expect(key.privateJwk).toMatchObject({ kty: 'OKP', crv: 'Ed25519', d: expect.any(String) })

    const { instanceId } = await cloud.register(key, INPUT)
    expect(fake.instances.get(instanceId)).toMatchObject({ keyThumbprint: key.thumbprint, productLine: 'airtrove' })
    expect(await cloud.register(key, INPUT)).toEqual({ instanceId })
    const anonymous = await cloud.sync(key, INPUT)
    expect(anonymous).toMatchObject({
      instanceId,
      account: null,
      services: [],
      links: expect.objectContaining({ manage: `${ORIGIN}/instances` }),
      license: null,
    })
    expect(anonymous.rules).toMatchObject({ certificate: expect.any(String), refreshAfter: expect.any(String) })

    const claim = await cloud.claim(key)
    expect(claim).toEqual({
      userCode: expect.stringMatching(/^[A-Z]{4}-[A-Z]{4}$/u),
      verificationUri: `${ORIGIN}/claim`,
      verificationUriComplete: `${ORIGIN}/claim?code=${encodeURIComponent(claim.userCode)}`,
      expiresIn: 900,
    })
    fake.approveClaim(claim.userCode, ACCOUNT)
    expect(await cloud.sync(key, INPUT)).toMatchObject({
      instanceId,
      account: ACCOUNT,
      services: [{ key: 'hosted_download', endpoint: fake.serviceEndpoint, limits: FREE_HOSTED_LIMITS }],
      links: expect.objectContaining({ manage: `${ORIGIN}/instances` }),
      license: null,
    })
    const claimed = cloud.claim(key)
    await expect(claimed).rejects.toBeInstanceOf(CloudRefusedError)
    await expect(claimed).rejects.toMatchObject({ reason: 'instance-claimed' })

    fake.grant(instanceId)
    const { license } = await cloud.sync(key, INPUT)
    expect(license).toMatchObject({
      edition: 'pro',
      entitlements: ['pro'],
      certificate: expect.any(String),
      certificateImage: {
        url: expect.stringMatching(/^https:\/\/cloud\.test\/v1\/licenses\/.+\/certificate-image$/u),
        sha256: expect.stringMatching(/^[0-9a-f]{64}$/u),
      },
    })
    const certUrl = license?.certificateImage?.url ?? ''
    const certSha = license?.certificateImage?.sha256 ?? ''
    const fetched = await cloud.fetchCertificateImage(key, certUrl)
    expect(fetched).toEqual({
      status: 'ok',
      svg: expect.stringContaining('<svg'),
      sha256: certSha,
    })
    expect(await cloud.fetchCertificateImage(key, certUrl, certSha)).toEqual({ status: 'not-modified' })

    const unreachable = createCloud(ORIGIN, async () => {
      throw new TypeError('offline')
    })
    await expect(unreachable.fetchCertificateImage(key, certUrl)).rejects.toBeInstanceOf(CloudUnavailableError)

    const unauthorized = createCloud(ORIGIN, async () => new Response(null, { status: 401 }))
    await expect(unauthorized.fetchCertificateImage(key, certUrl)).rejects.toBeInstanceOf(CloudUnauthorizedError)

    const serverError = createCloud(
      ORIGIN,
      async () => new Response('boom', { status: 503, statusText: 'Unavailable' }),
    )
    await expect(serverError.fetchCertificateImage(key, certUrl)).rejects.toBeInstanceOf(CloudUnavailableError)

    const attachment = await cloud.attach(key, `${fake.serviceEndpoint}/`, {
      ...INPUT,
      joinUrl: 'https://app.test/api/downloaders/joins',
      downloaderId: 'dl-1',
      joinCode: 'akj_code',
    })
    expect(attachment).toEqual({
      attachmentId: expect.stringMatching(/^att_/u),
      status: 'pending',
      nodes: [],
      nodesWanted: 1,
    })
    expect(fake.attachmentRequests).toMatchObject([{ downloaderId: 'dl-1', joinCode: 'akj_code' }])
  })

  it('submits hosted tasks to the queue, which starts them on a joined node within the account limit, resumes and withdraws them', async () => {
    const { fake, cloud } = setup()
    const key = await cloud.generateKey()
    const { instanceId } = await cloud.register(key, INPUT)
    fake.connect(instanceId, ACCOUNT)
    const { attachmentId } = await cloud.attach(key, fake.serviceEndpoint, {
      ...INPUT,
      joinUrl: 'https://app.test/api/downloaders/joins',
      downloaderId: 'dl-1',
      joinCode: 'akj_code',
    })
    const task = (downloadId: string) => ({
      serviceEndpoint: fake.serviceEndpoint,
      attachmentId,
      downloadId,
      class: 'torrent' as const,
    })

    expect(await cloud.submitTask(key, task('d1'))).toEqual({ downloadId: 'd1', status: 'queued', reason: 'pool-full' })

    const frames: Array<Record<string, unknown>> = []
    const node = fake.connectNode('node-1', (frame) => frames.push(frame))
    expect(frames).toContainEqual(expect.objectContaining({ type: 'join.request', attachmentId, joinCode: 'akj_code' }))
    node.receive({ type: 'join.result', attachmentId, ok: true })
    expect(frames).toContainEqual({ type: 'task.start', attachmentId, downloadId: 'd1', resume: false })
    expect(await cloud.submitTask(key, task('d1'))).toEqual({ downloadId: 'd1', status: 'starting' })
    node.receive({ type: 'usage.report', attachmentId, downloadId: 'd1', state: 'running' })
    expect(await cloud.submitTask(key, task('d1'))).toEqual({ downloadId: 'd1', status: 'running' })

    expect(await cloud.submitTask(key, task('d2'))).toEqual({
      downloadId: 'd2',
      status: 'queued',
      reason: 'account-limit',
    })
    node.receive({ type: 'usage.report', attachmentId, downloadId: 'd1', state: 'paused' })
    expect(frames).toContainEqual({ type: 'task.start', attachmentId, downloadId: 'd2', resume: false })

    expect(await cloud.resumeTask(key, task('d1'))).toEqual({
      downloadId: 'd1',
      status: 'queued',
      reason: 'account-limit',
    })
    node.receive({ type: 'task.released', attachmentId, downloadId: 'd2', reason: 'refused' })
    expect(fake.tasks.has(`${attachmentId}:d2`)).toBe(false)
    fake.schedule()
    expect(frames).toContainEqual({ type: 'task.start', attachmentId, downloadId: 'd1', resume: true })

    await cloud.submitTask(key, task('d3'))
    await expect(cloud.withdrawTask(key, task('d3'))).resolves.toBeUndefined()
    expect(fake.tasks.has(`${attachmentId}:d3`)).toBe(false)
    await expect(cloud.withdrawTask(key, task('d1'))).rejects.toBeInstanceOf(CloudUnavailableError)

    node.close()
    expect(fake.tasks.has(`${attachmentId}:d1`)).toBe(false)
  })

  it('starts up to five hosted tasks at once on a paid account, as the cloud schedules by tier', async () => {
    const { fake, cloud } = setup()
    const key = await cloud.generateKey()
    const { instanceId } = await cloud.register(key, INPUT)
    fake.connect(instanceId, ACCOUNT)
    fake.grant(instanceId)
    const { attachmentId } = await cloud.attach(key, fake.serviceEndpoint, {
      ...INPUT,
      joinUrl: 'https://app.test/api/downloaders/joins',
      downloaderId: 'dl-1',
      joinCode: 'akj_code',
    })
    const node = fake.connectNode('node-1', () => {})
    node.receive({ type: 'join.result', attachmentId, ok: true })
    const task = (downloadId: string) => ({
      serviceEndpoint: fake.serviceEndpoint,
      attachmentId,
      downloadId,
      class: 'torrent' as const,
    })

    for (const id of ['d1', 'd2', 'd3', 'd4', 'd5']) {
      expect(await cloud.submitTask(key, task(id))).toEqual({ downloadId: id, status: 'starting' })
    }
    expect(await cloud.submitTask(key, task('d6'))).toEqual({
      downloadId: 'd6',
      status: 'queued',
      reason: 'account-limit',
    })
    node.close()
  })

  it('reports an unknown key as unauthorized, a refused attachment by its reason, and anything else as unavailable', async () => {
    const { fake, cloud } = setup()
    const key = await cloud.generateKey()
    await expect(cloud.sync(key, INPUT)).rejects.toBeInstanceOf(CloudUnauthorizedError)
    await expect(cloud.claim(key)).rejects.toBeInstanceOf(CloudUnauthorizedError)

    const { instanceId } = await cloud.register(key, INPUT)
    const attachInput = { ...INPUT, joinUrl: 'https://app.test/api/downloaders/joins', downloaderId: 'dl-1' }
    await expect(cloud.attach(key, fake.serviceEndpoint, attachInput)).rejects.toMatchObject({
      name: 'CloudRefusedError',
      reason: 'account-required',
    })
    fake.connect(instanceId, ACCOUNT)
    fake.exhaust(ACCOUNT.id)
    await expect(cloud.attach(key, fake.serviceEndpoint, attachInput)).rejects.toMatchObject({
      reason: 'quota-exhausted',
      message: "The account's hosted download allowance is used up.",
    })
    fake.exhaust(ACCOUNT.id, false)
    const mismatch = cloud.attach(key, fake.serviceEndpoint, { ...attachInput, instanceUrl: 'https://other.test' })
    await expect(mismatch).rejects.toBeInstanceOf(CloudUnavailableError)
    await expect(mismatch).rejects.toThrow(/403.*not the registered instance URL/u)
  })

  it('reports an unreachable cloud, a bare error and an unexpected body as unavailable', async () => {
    const key = await setup().cloud.generateKey()
    const offline = createCloud(ORIGIN, async () => {
      throw new TypeError('fetch failed')
    })
    await expect(offline.register(key, INPUT)).rejects.toBeInstanceOf(CloudUnavailableError)

    const failing = createCloud(ORIGIN, async () => new Response('oops', { status: 500, statusText: 'Server Error' }))
    await expect(failing.register(key, INPUT)).rejects.toThrow(/500.*Server Error/u)

    const titled = createCloud(ORIGIN, async () => Response.json({ title: 'Busy' }, { status: 503 }))
    await expect(titled.register(key, INPUT)).rejects.toThrow(/503.*Busy/u)

    const odd = createCloud(ORIGIN, async () => Response.json({ unexpected: true }))
    await expect(odd.sync(key, INPUT)).rejects.toThrow(/not as expected/u)

    const bare = createCloud(ORIGIN, async () => new Response(null, { status: 401 }))
    await expect(bare.sync(key, INPUT)).rejects.toThrow('The cloud does not know the instance key.')
  })

  it('takes a refusal only with the status the cloud gives it, and leaves out a service it cannot read', async () => {
    const key = await setup().cloud.generateKey()
    const problem = (code: string, status: number) =>
      createCloud(ORIGIN, async () => Response.json({ type: `https://cloud.test/problems/${code}` }, { status }))
    await expect(problem('quota-exhausted', 500).register(key, INPUT)).rejects.toBeInstanceOf(CloudUnavailableError)
    await expect(problem('quota-exhausted', 403).register(key, INPUT)).rejects.toBeInstanceOf(CloudRefusedError)
    await expect(problem('instance-claimed', 403).register(key, INPUT)).rejects.toBeInstanceOf(CloudUnavailableError)

    const hosted = { key: 'hosted_download', endpoint: `${ORIGIN}/v1/hosted-download`, limits: {} }
    const mixed = createCloud(ORIGIN, async () =>
      Response.json({
        instanceId: 'ins_1',
        account: ACCOUNT,
        services: [{ key: 'future_thing' }, hosted],
        license: null,
      }),
    )
    expect((await mixed.sync(key, INPUT)).services).toEqual([hosted])
  })

  it('is built in at cloud.tftt.cc', () => {
    expect(CLOUD_ORIGIN).toBe('https://cloud.tftt.cc')
  })

  it('keeps the pages the cloud names for the instance, and drops links it cannot read', async () => {
    const { cloud } = setup()
    const key = await cloud.generateKey()
    const { instanceId } = await cloud.register(key, INPUT)
    expect((await cloud.sync(key, INPUT)).links).toEqual({
      manage: `${ORIGIN}/instances`,
      editions: {
        plus: `${ORIGIN}/products/airtrove?edition=plus&instance=${instanceId}#editions`,
        pro: `${ORIGIN}/products/airtrove?edition=pro&instance=${instanceId}#editions`,
      },
      services: { hosted_download: `${ORIGIN}/products/airtrove?instance=${instanceId}#service-hosted_download` },
    })

    const odd = createCloud(ORIGIN, async () =>
      Response.json({ instanceId: 'ins_1', account: null, services: [], links: { manage: 'nope' }, license: null }),
    )
    expect((await odd.sync(key, INPUT)).links).toBeNull()
  })
})
