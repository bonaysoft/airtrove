import { base64url, calculateJwkThumbprint, decodeProtectedHeader, generateKeyPair, importJWK, jwtVerify, SignJWT } from 'jose'
import { createFakeHashCache, sha256Base64url } from './hash-cache'

export interface FakeCloudOptions {
  origin: string
  clock?: () => number
  schedulingDelayMs?: number
  hasHashCache?: boolean
}

export interface RecordedRegistration {
  instanceId: string
  keyThumbprint: string
  productLine: string
  instanceUrl: string
  version: string
}

export interface RecordedAttachment {
  attachmentId: string
  instanceId: string
  keyThumbprint: string
  instanceUrl: string
  joinUrl: string
  downloaderId: string
  joinCode?: string
}

export interface FakeLicense {
  id: string
  edition: string
  entitlements: string[]
  limits?: Record<string, number>
}

export interface FakeAccount {
  id: string
  name: string
}

interface Instance extends RecordedRegistration {
  account: FakeAccount | null
  license: FakeLicense | null
}

interface Claim {
  instanceId: string
  expiresAt: number
}

export type FakeNodeFrame = Record<string, unknown> & { type: string }

interface Attachment {
  attachmentId: string
  instanceId: string
  instanceUrl: string
  joinUrl: string
  downloaderId: string
  joinCode?: string
  nodes: string[]
}

export interface FakeTask {
  attachmentId: string
  downloadId: string
  accountId: string
  class: 'direct' | 'torrent'
  status: 'queued' | 'starting' | 'running' | 'paused'
  reason?: 'account-limit' | 'pool-full'
  nodeId?: string
  resume?: boolean
  resumed?: boolean
  arrival: number
}

interface NodeChannel {
  send(frame: FakeNodeFrame): void
  serves: Set<string>
}

const PROOF_SKEW_SECONDS = 60
const CLAIM_TTL_SECONDS = 900
const HOSTED_DOWNLOAD = 'hosted_download'
export const FREE_HOSTED_LIMITS = {
  'hosted_download.bytes_per_month': 107374182400,
}
const HOSTED_SLOTS = { free: 1, paid: 5 }

export function createFakeCloud({
  origin,
  clock = Date.now,
  schedulingDelayMs = 1_000,
  hasHashCache = false,
}: FakeCloudOptions) {
  const instances = new Map<string, Instance>()
  const claims = new Map<string, Claim>()
  const seenProofs = new Set<string>()
  const attachmentRequests: RecordedAttachment[] = []
  const attachments = new Map<string, Attachment>()
  const nodesWanted = new Map<string, number>()
  const channels = new Map<string, NodeChannel>()
  const tasks = new Map<string, FakeTask>()
  let arrivals = 0
  const exhausted = new Set<string>()
  const signingKey = generateKeyPair('EdDSA', { crv: 'Ed25519' })
  const rulesSigningKey = importJWK(FAKE_RULES_KEY.private, 'EdDSA')
  const serviceEndpoint = `${origin}/v1/hosted-download`
  const hashCache = createFakeHashCache({ endpoint: `${origin}/v1/hash-cache`, clock, problem })

  function byThumbprint(thumbprint: string) {
    for (const instance of instances.values()) if (instance.keyThumbprint === thumbprint) return instance
    return undefined
  }

  function instanceOf(instanceId: string) {
    const instance = instances.get(instanceId)
    if (!instance) throw new Error(`No instance ${instanceId}`)
    return instance
  }

  async function verifyProof(request: Request, accessToken?: string): Promise<string | Response> {
    const proof = request.headers.get('DPoP')
    if (!proof) return problem(401, 'invalid-dpop-proof', 'A DPoP proof is required.')
    if (accessToken === undefined && request.headers.has('Authorization')) {
      return problem(400, 'unexpected-authorization', 'The cloud calls carry no Authorization header.')
    }
    try {
      const header = decodeProtectedHeader(proof)
      if (header.typ !== 'dpop+jwt' || header.alg !== 'EdDSA' || !header.jwk) throw new Error('bad header')
      const jwk = header.jwk as { kty?: string; crv?: string; x?: string; d?: string }
      if (jwk.kty !== 'OKP' || jwk.crv !== 'Ed25519' || !jwk.x || jwk.d) throw new Error('bad key')
      const { payload } = await jwtVerify(proof, await importJWK(header.jwk, 'EdDSA'), {
        typ: 'dpop+jwt',
        currentDate: new Date(clock()),
      })
      const now = Math.floor(clock() / 1000)
      const url = new URL(request.url)
      if (payload.htm !== request.method) throw new Error('htm')
      if (payload.htu !== `${url.origin}${url.pathname}`) throw new Error('htu')
      if (typeof payload.iat !== 'number' || Math.abs(payload.iat - now) > PROOF_SKEW_SECONDS) throw new Error('iat')
      if (typeof payload.jti !== 'string' || !payload.jti) throw new Error('jti')
      const ath = accessToken === undefined ? undefined : await sha256Base64url(accessToken)
      if (payload.ath !== ath) throw new Error('ath')
      const thumbprint = await calculateJwkThumbprint({ kty: 'OKP', crv: 'Ed25519', x: jwk.x })
      const replayKey = `${thumbprint}:${payload.jti}`
      if (seenProofs.has(replayKey)) throw new Error('replay')
      seenProofs.add(replayKey)
      return thumbprint
    } catch (error) {
      return problem(401, 'invalid-dpop-proof', `The DPoP proof is invalid (${(error as Error).message}).`)
    }
  }

  function servicesOf(instance: Instance) {
    if (!instance.account) return []
    return [
      { key: HOSTED_DOWNLOAD, endpoint: serviceEndpoint, limits: FREE_HOSTED_LIMITS },
      ...(hasHashCache
        ? [{ key: 'hash_cache', endpoint: `${origin}/v1/hash-cache`, limits: { 'hash_cache.hits': 20 } }]
        : []),
    ]
  }

  async function certificateImageOf(license: FakeLicense) {
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="360" height="500" viewBox="0 0 360 500"><rect width="360" height="500" rx="14" fill="#ffffff"/><text x="180" y="250" text-anchor="middle" font-size="16" fill="#1c1917">${license.edition.toUpperCase()} ${license.id}</text></svg>`
    const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(svg))
    const sha256 = [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, '0')).join('')
    return { svg, sha256, url: `${origin}/v1/licenses/${encodeURIComponent(license.id)}/certificate-image` }
  }

  async function licenseOf(instance: Instance) {
    if (!instance.license) return null
    const { privateKey } = await signingKey
    const image = await certificateImageOf(instance.license)
    const certificate = await new SignJWT({
      license_id: instance.license.id,
      product_line: instance.productLine,
      instance_url: instance.instanceUrl,
      edition: instance.license.edition,
      entitlements: instance.license.entitlements,
      certificate_image_sha256: image.sha256,
      cnf: { jkt: instance.keyThumbprint },
    })
      .setProtectedHeader({ typ: 'license+jwt', alg: 'EdDSA', kid: 'fake-cloud-1' })
      .setIssuer(origin)
      .setSubject(instance.instanceId)
      .setIssuedAt(Math.floor(clock() / 1000))
      .setExpirationTime(Math.floor(clock() / 1000) + 30 * 24 * 3600)
      .sign(privateKey)
    return {
      id: instance.license.id,
      edition: instance.license.edition,
      status: 'active',
      entitlements: instance.license.entitlements,
      limits: instance.license.limits ?? {},
      refreshAfter: new Date(clock() + 6 * 3600_000).toISOString(),
      certificate,
      certificateImage: { url: image.url, sha256: image.sha256 },
    }
  }

  async function rulesOf(instance: Instance) {
    const current = instance.license
      ? {
          ...editionRules(instance.license.edition),
          license_id: instance.license.id,
        }
      : null
    const certificate = await new SignJWT({
      product_line: instance.productLine,
      baseline: { quotas: { storages: 1, downloadNodes: 1, members: 5, indexers: 1, notificationChannels: 1, listLinks: 1 } },
      editions: [editionRules('plus'), editionRules('pro')],
      current,
    })
      .setProtectedHeader({ typ: 'rules+jwt', alg: 'EdDSA', kid: 'fake-cloud-rules' })
      .setIssuer(origin)
      .setSubject(instance.instanceId)
      .setIssuedAt(Math.floor(clock() / 1000))
      .setExpirationTime(Math.floor(clock() / 1000) + 7 * 24 * 3600)
      .sign(await rulesSigningKey)
    return { certificate, refreshAfter: new Date(clock() + 6 * 3600_000).toISOString() }
  }

  async function synced(instance: Instance) {
    return {
      instanceId: instance.instanceId,
      account: instance.account,
      services: servicesOf(instance),
      links: linksOf(instance),
      license: await licenseOf(instance),
      rules: await rulesOf(instance),
    }
  }

  function linksOf(instance: Instance) {
    return {
      manage: `${origin}/instances`,
      editions: {
        plus: `${origin}/products/airtrove?edition=plus&instance=${instance.instanceId}#editions`,
        pro: `${origin}/products/airtrove?edition=pro&instance=${instance.instanceId}#editions`,
      },
      services: { hosted_download: `${origin}/products/airtrove?instance=${instance.instanceId}#service-hosted_download` },
    }
  }

  function hostedSlots(accountId: string) {
    const paid = [...instances.values()].some(
      (instance) => instance.account?.id === accountId && instance.license !== null,
    )
    return paid ? HOSTED_SLOTS.paid : HOSTED_SLOTS.free
  }

  function taskKey(attachmentId: string, downloadId: string) {
    return `${attachmentId}:${downloadId}`
  }

  function taskState(task: FakeTask) {
    const waiting = task.status === 'queued' || (task.status === 'paused' && task.resume === true)
    return {
      downloadId: task.downloadId,
      status: waiting ? 'queued' : task.status,
      ...(waiting && task.reason ? { reason: task.reason } : {}),
    }
  }

  function requestJoins(attachment: Attachment) {
    if (!attachment.joinCode) return
    if (attachment.nodes.length >= (nodesWanted.get(attachment.instanceId) ?? 1)) return
    const nodeId = [...channels.keys()].find((id) => !attachment.nodes.includes(id))
    if (!nodeId) return
    channels.get(nodeId)?.send({
      type: 'join.request',
      requestId: crypto.randomUUID(),
      attachmentId: attachment.attachmentId,
      instanceUrl: attachment.instanceUrl,
      joinUrl: attachment.joinUrl,
      joinCode: attachment.joinCode,
    })
  }

  function pump() {
    const waiting = [...tasks.values()]
      .filter((task) => task.status === 'queued' || (task.status === 'paused' && task.resume))
      .sort((a, b) => a.arrival - b.arrival)
    for (const task of waiting) {
      const limit = hostedSlots(task.accountId)
      const busy = [...tasks.values()].filter(
        (other) =>
          other.accountId === task.accountId &&
          other.class === task.class &&
          (other.status === 'starting' || other.status === 'running'),
      ).length
      if (busy >= limit) {
        task.reason = 'account-limit'
        continue
      }
      const joined = attachments.get(task.attachmentId)?.nodes ?? []
      const serving = (id: string | undefined) => (id ? channels.get(id)?.serves.has(task.attachmentId) : false)
      const nodeId = task.resume ? task.nodeId : joined.find(serving)
      if (!nodeId || !serving(nodeId)) {
        task.reason = 'pool-full'
        continue
      }
      const resume = task.resume === true
      Object.assign(task, { status: 'starting', nodeId, reason: undefined, resume: undefined, resumed: resume })
      channels.get(nodeId)?.send({ type: 'task.start', attachmentId: task.attachmentId, downloadId: task.downloadId, resume })
    }
  }

  function endTask(attachmentId: string, downloadId: string) {
    tasks.delete(taskKey(attachmentId, downloadId))
    pump()
  }

  function releaseTask(task: FakeTask, reason: unknown) {
    const resumed = task.resumed === true
    if (reason === 'refused') {
      if (resumed) Object.assign(task, { status: 'paused', resume: undefined, resumed: undefined })
      else tasks.delete(taskKey(task.attachmentId, task.downloadId))
    } else if (resumed) {
      Object.assign(task, { status: 'paused', resume: true, resumed: undefined })
    } else {
      Object.assign(task, { status: 'queued', nodeId: undefined, resumed: undefined })
    }
    setTimeout(pump, schedulingDelayMs)
  }

  function connectNode(nodeId: string, send: (frame: FakeNodeFrame) => void) {
    const channel: NodeChannel = { send, serves: new Set() }
    channels.set(nodeId, channel)
    for (const attachment of attachments.values()) requestJoins(attachment)
    pump()
    return {
      receive(frame: FakeNodeFrame) {
        const attachmentId = typeof frame.attachmentId === 'string' ? frame.attachmentId : ''
        const downloadId = typeof frame.downloadId === 'string' ? frame.downloadId : ''
        if (frame.type === 'node.hello') {
          send({ type: 'cloud.welcome', nodeId, serverTime: clock() })
          const listed = Array.isArray(frame.attachments) ? (frame.attachments as Array<{ attachmentId?: string }>) : []
          channel.serves.clear()
          for (const item of listed) {
            const attachment = item.attachmentId ? attachments.get(item.attachmentId) : undefined
            if (!attachment) continue
            if (!attachment.nodes.includes(nodeId)) attachment.nodes.push(nodeId)
            channel.serves.add(attachment.attachmentId)
          }
          pump()
          return
        }
        if (frame.type === 'join.result') {
          const attachment = attachments.get(attachmentId)
          if (attachment && frame.ok === true) {
            if (!attachment.nodes.includes(nodeId)) attachment.nodes.push(nodeId)
            attachment.joinCode = undefined
            channel.serves.add(attachmentId)
          }
          pump()
          return
        }
        const task = tasks.get(taskKey(attachmentId, downloadId))
        if (!task || task.nodeId !== nodeId) return
        if (frame.type === 'task.released') {
          if (task.status === 'starting') releaseTask(task, frame.reason)
        }
        else if (frame.type === 'usage.report') {
          if (frame.final === true) endTask(attachmentId, downloadId)
          else if (frame.state === 'paused') {
            task.status = 'paused'
            pump()
          } else if (task.status === 'starting') task.status = 'running'
        }
      },
      close() {
        if (channels.get(nodeId) === channel) channels.delete(nodeId)
        for (const task of [...tasks.values()]) {
          if (task.nodeId === nodeId && (task.status === 'starting' || task.status === 'running')) {
            tasks.delete(taskKey(task.attachmentId, task.downloadId))
          }
        }
        pump()
      },
    }
  }

  function connect(instanceId: string, account: FakeAccount) {
    instanceOf(instanceId).account = account
  }

  function approveClaim(userCode: string, account: FakeAccount) {
    const claim = claims.get(userCode)
    if (!claim || claim.expiresAt < clock()) throw new Error(`No pending claim ${userCode}`)
    claims.delete(userCode)
    connect(claim.instanceId, account)
  }

  async function handle(request: Request): Promise<Response> {
    const url = new URL(request.url)
    const route = `${request.method} ${url.pathname}`

    if (route === 'GET /admin/instances') return json([...instances.values()])
    if (route === 'GET /admin/attachments') return json(attachmentRequests)
    if (route === 'GET /admin/tasks') return json([...tasks.values()])
    const approval = url.pathname.match(/^\/admin\/claims\/([^/]+)\/approval$/u)
    if (approval && request.method === 'PUT') {
      const body = (await request.json().catch(() => ({}))) as Partial<FakeAccount>
      try {
        approveClaim(decodeURIComponent(approval[1] ?? ''), {
          id: body.id ?? `acc_${crypto.randomUUID()}`,
          name: body.name ?? 'Test account',
        })
      } catch (error) {
        return problem(404, 'claim-not-found', (error as Error).message)
      }
      return new Response(null, { status: 204 })
    }
    const owner = url.pathname.match(/^\/admin\/instances\/([^/]+)\/account$/u)
    if (owner && request.method === 'DELETE') {
      const instance = instances.get(decodeURIComponent(owner[1] ?? ''))
      if (!instance) return problem(404, 'not-found', 'No such instance.')
      instance.account = null
      return new Response(null, { status: 204 })
    }
    const grant = url.pathname.match(/^\/admin\/instances\/([^/]+)\/license$/u)
    if (grant) {
      const instance = instances.get(decodeURIComponent(grant[1] ?? ''))
      if (!instance) return problem(404, 'not-found', 'No such instance.')
      if (request.method === 'PUT') {
        const body = (await request.json()) as Partial<Omit<FakeLicense, 'id'>>
        instance.license = {
          id: instance.license?.id ?? `lic_${crypto.randomUUID()}`,
          edition: body.edition ?? 'pro',
          entitlements: body.entitlements ?? ['pro'],
          ...(body.limits ? { limits: body.limits } : {}),
        }
        return json(instance)
      }
      if (request.method === 'DELETE') {
        instance.license = null
        return new Response(null, { status: 204 })
      }
    }

    if (route === 'POST /v1/instances') {
      const thumbprint = await verifyProof(request)
      if (thumbprint instanceof Response) return thumbprint
      const body = (await request.json()) as Partial<RecordedRegistration>
      if (!body.productLine || !body.instanceUrl || !body.version) {
        return problem(422, 'validation-error', 'productLine, instanceUrl and version are required.')
      }
      const existing = byThumbprint(thumbprint)
      if (existing) return json({ instanceId: existing.instanceId }, 200)
      const instanceId = `ins_${crypto.randomUUID()}`
      instances.set(instanceId, {
        instanceId,
        keyThumbprint: thumbprint,
        productLine: body.productLine,
        instanceUrl: body.instanceUrl,
        version: body.version,
        account: null,
        license: null,
      })
      return json({ instanceId }, 201)
    }

    if (route === 'POST /v1/instances/claims') {
      const thumbprint = await verifyProof(request)
      if (thumbprint instanceof Response) return thumbprint
      const instance = byThumbprint(thumbprint)
      if (!instance) return problem(401, 'unregistered-instance', 'The instance key is not registered.')
      if (instance.account) return problem(409, 'instance-claimed', 'The instance already belongs to an account.')
      const tail = base64url.encode(crypto.getRandomValues(new Uint8Array(6))).toUpperCase().replace(/[^A-Z]/gu, 'X')
      const userCode = `${tail.slice(0, 4)}-${tail.slice(4, 8)}`
      claims.set(userCode, { instanceId: instance.instanceId, expiresAt: clock() + CLAIM_TTL_SECONDS * 1000 })
      const verificationUri = `${origin}/claim`
      return json(
        {
          userCode,
          verificationUri,
          verificationUriComplete: `${verificationUri}?code=${encodeURIComponent(userCode)}`,
          expiresIn: CLAIM_TTL_SECONDS,
        },
        201,
      )
    }

    if (route === 'POST /v1/license/sync') {
      const thumbprint = await verifyProof(request)
      if (thumbprint instanceof Response) return thumbprint
      const instance = byThumbprint(thumbprint)
      if (!instance) return problem(401, 'unregistered-instance', 'The instance key is not registered.')
      const body = (await request.json()) as Record<string, unknown>
      if ('usage' in body) return problem(422, 'validation-error', 'The sync carries no usage.')
      if (typeof body.instanceUrl === 'string') instance.instanceUrl = body.instanceUrl
      if (typeof body.version === 'string') instance.version = body.version
      return json(await synced(instance))
    }

    const certImageRoute =
      request.method === 'GET' ? url.pathname.match(/^\/v1\/licenses\/([^/]+)\/certificate-image$/u) : null
    if (certImageRoute) {
      const thumbprint = await verifyProof(request)
      if (thumbprint instanceof Response) return thumbprint
      const instance = byThumbprint(thumbprint)
      if (!instance) return problem(401, 'unregistered-instance', 'The instance key is not registered.')
      const licenseId = decodeURIComponent(certImageRoute[1] ?? '')
      if (!instance.license || instance.license.id !== licenseId) {
        return problem(404, 'not-found', 'License certificate image not found.')
      }
      const { svg, sha256 } = await certificateImageOf(instance.license)
      const etag = `"${sha256}"`
      if (request.headers.get('If-None-Match') === etag) {
        return new Response(null, { status: 304, headers: { ETag: etag } })
      }
      return new Response(svg, {
        status: 200,
        headers: {
          'Content-Type': 'image/svg+xml',
          ETag: etag,
          'Cache-Control': 'private, no-cache, no-transform',
        },
      })
    }

    if (route === 'POST /v1/hosted-download/attachments') {
      const thumbprint = await verifyProof(request)
      if (thumbprint instanceof Response) return thumbprint
      const instance = byThumbprint(thumbprint)
      if (!instance) return problem(401, 'unregistered-instance', 'The instance key is not registered.')
      if (!instance.account) return problem(403, 'account-required', 'The instance does not belong to an account.')
      if (servicesOf(instance).length === 0 || exhausted.has(instance.account.id)) {
        return problem(403, 'quota-exhausted', "The account's hosted download allowance is used up.")
      }
      const body = (await request.json()) as Partial<RecordedAttachment>
      if (body.instanceUrl !== instance.instanceUrl) {
        return problem(403, 'instance-url-mismatch', 'instanceUrl is not the registered instance URL.')
      }
      if (!body.joinUrl || !body.downloaderId) return problem(422, 'validation-error', 'joinUrl and downloaderId are required.')
      const previous = [...attachments.values()].find((item) => item.instanceId === instance.instanceId)
      const attachmentId = previous?.attachmentId ?? `att_${base64url.encode(crypto.getRandomValues(new Uint8Array(12)))}`
      const attachment: Attachment = previous ?? {
        attachmentId,
        instanceId: instance.instanceId,
        instanceUrl: body.instanceUrl,
        joinUrl: body.joinUrl,
        downloaderId: body.downloaderId,
        nodes: [],
      }
      Object.assign(attachment, { instanceUrl: body.instanceUrl, joinUrl: body.joinUrl, downloaderId: body.downloaderId })
      if (body.joinCode) attachment.joinCode = body.joinCode
      attachments.set(attachmentId, attachment)
      requestJoins(attachment)
      attachmentRequests.push({
        attachmentId,
        instanceId: instance.instanceId,
        keyThumbprint: thumbprint,
        instanceUrl: body.instanceUrl,
        joinUrl: body.joinUrl,
        downloaderId: body.downloaderId,
        ...(body.joinCode ? { joinCode: body.joinCode } : {}),
      })
      return json(
        {
          attachmentId,
          status: attachment.nodes.length > 0 ? 'joined' : 'pending',
          downloaderId: body.downloaderId,
          nodes: attachment.nodes,
          nodesWanted: nodesWanted.get(instance.instanceId) ?? 1,
        },
        previous ? 200 : 201,
      )
    }

    const taskRoute = url.pathname.match(/^\/v1\/hosted-download\/attachments\/([^/]+)\/tasks(?:\/([^/]+)(\/resume)?)?$/u)
    if (taskRoute) {
      const thumbprint = await verifyProof(request)
      if (thumbprint instanceof Response) return thumbprint
      const instance = byThumbprint(thumbprint)
      if (!instance) return problem(401, 'unregistered-instance', 'The instance key is not registered.')
      const attachmentId = decodeURIComponent(taskRoute[1] ?? '')
      const attachment = attachments.get(attachmentId)
      if (!attachment || attachment.instanceId !== instance.instanceId) {
        return problem(404, 'not-found', 'No such attachment.')
      }
      if (!instance.account || servicesOf(instance).length === 0) {
        return problem(403, 'account-required', 'The account may not use hosted download.')
      }
      const pathDownloadId = taskRoute[2] ? decodeURIComponent(taskRoute[2]) : undefined
      if (request.method === 'POST' && !pathDownloadId) {
        const body = (await request.json().catch(() => ({}))) as { downloadId?: string; class?: string }
        if (!body.downloadId) return problem(422, 'validation-error', 'downloadId is required.')
        const key = taskKey(attachmentId, body.downloadId)
        const existing = tasks.get(key)
        if (!existing) {
          tasks.set(key, {
            attachmentId,
            downloadId: body.downloadId,
            accountId: instance.account.id,
            class: parseTaskClass(body.class),
            status: 'queued',
            arrival: arrivals++,
          })
          pump()
        }
        return json(taskState(tasks.get(key) as FakeTask), 202)
      }
      const task = pathDownloadId ? tasks.get(taskKey(attachmentId, pathDownloadId)) : undefined
      if (request.method === 'POST' && taskRoute[3]) {
        if (!task) return problem(404, 'not-found', 'No such task.')
        if (task.status === 'paused') {
          task.resume = true
          task.arrival = arrivals++
          pump()
        }
        return json(taskState(task), 202)
      }
      if (request.method === 'DELETE' && pathDownloadId && !taskRoute[3]) {
        if (task && task.status !== 'queued') return problem(409, 'task-running', 'A running task is canceled through its node.')
        tasks.delete(taskKey(attachmentId, pathDownloadId))
        return new Response(null, { status: 204 })
      }
    }

    if (url.pathname.startsWith('/v1/hash-cache/reports/')) {
      const permit = request.headers.get('Authorization')?.match(/^DPoP (\S+)$/u)?.[1]
      const nodeThumbprint = await verifyProof(request, permit ?? '')
      if (nodeThumbprint instanceof Response) return nodeThumbprint
      const claims = await hashCache.readPermit(permit ?? '', nodeThumbprint)
      const instance = claims && instances.get(claims.instanceId)
      if (instance?.keyThumbprint !== claims?.signerThumbprint || !instance) {
        return problem(401, 'invalid-permit', 'A permit signed by the instance for this node is required.')
      }
      return hashCache.report(request, {
        instanceId: instance.instanceId,
        accountId: instance.account?.id ?? null,
        nodeThumbprint,
      })
    }

    if (url.pathname.startsWith('/v1/hash-cache/')) {
      const thumbprint = await verifyProof(request)
      if (thumbprint instanceof Response) return thumbprint
      const instance = byThumbprint(thumbprint)
      if (!instance) return problem(401, 'unregistered-instance', 'The instance key is not registered.')
      return hashCache.handle(request, instance.instanceId, instance.account?.id ?? null)
    }

    return problem(404, 'not-found', `${route} is not served by the fake cloud.`)
  }

  return {
    origin,
    serviceEndpoint,
    hashCache,
    handle,
    instances,
    attachmentRequests,
    attachments,
    tasks,
    connectNode,
    schedule: pump,
    setNodesWanted(instanceId: string, count: number) {
      nodesWanted.set(instanceId, count)
      for (const attachment of attachments.values()) if (attachment.instanceId === instanceId) requestJoins(attachment)
    },
    joinNode(attachmentId: string, nodeId: string) {
      const attachment = attachments.get(attachmentId)
      if (!attachment) throw new Error(`No attachment ${attachmentId}`)
      if (!attachment.nodes.includes(nodeId)) attachment.nodes.push(nodeId)
      attachment.joinCode = undefined
      channels.get(nodeId)?.serves.add(attachmentId)
      pump()
    },
    connect,
    approveClaim,
    pendingClaims: () => [...claims.keys()],
    release(instanceId: string) {
      instanceOf(instanceId).account = null
    },
    exhaust(accountId: string, used = true) {
      if (used) exhausted.add(accountId)
      else exhausted.delete(accountId)
    },
    grant(instanceId: string, entitlements: string[] = ['pro'], extras: Partial<Omit<FakeLicense, 'id' | 'entitlements'>> = {}) {
      const instance = instanceOf(instanceId)
      instance.license = {
        id: instance.license?.id ?? `lic_${crypto.randomUUID()}`,
        edition: 'pro',
        ...extras,
        entitlements,
      }
    },
    revoke(instanceId: string) {
      instanceOf(instanceId).license = null
    },
  }
}

function editionRules(key: string) {
  if (key === 'pro') {
    return {
      key,
      name: 'Pro',
      rank: 2,
      quotas: {
        storages: null,
        downloadNodes: null,
        members: null,
        indexers: null,
        notificationChannels: null,
        listLinks: null,
      },
      features: ['pro', 'weeklyQuotas', 'autoUpgrade', 'multipleVersions', 'machineTranslatedSubtitles', 'emailInvites'],
    }
  }
  const plus = key === 'plus'
  return {
    key,
    name: plus ? 'Plus' : 'Community',
    rank: plus ? 1 : 0,
    quotas: plus
      ? { storages: 3, downloadNodes: 2, members: 15, indexers: 3, notificationChannels: 3, listLinks: 5 }
      : { storages: 1, downloadNodes: 1, members: 5, indexers: 1, notificationChannels: 1, listLinks: 1 },
    features: [],
  }
}

export type FakeCloud = ReturnType<typeof createFakeCloud>

export const FAKE_RULES_KEY = {
  public: 'L9lkqI0e8597f-A6xTpcZYCbz_3L2ejazFs5tM91eGQ',
  private: { kty: 'OKP', crv: 'Ed25519', x: 'L9lkqI0e8597f-A6xTpcZYCbz_3L2ejazFs5tM91eGQ', d: 'qeOM4ui08ckEEpgbf1xfyMJmWR9rl28q9l-06we1oqk' },
} as const

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })
}

function parseTaskClass(value: unknown): FakeTask['class'] {
  return value === 'direct' || value === 'torrent' ? value : 'torrent'
}

function problem(status: number, type: string, detail: string) {
  return new Response(JSON.stringify({ type: `https://cloud.test/problems/${type}`, title: type, status, detail }), {
    status,
    headers: { 'Content-Type': 'application/problem+json' },
  })
}
