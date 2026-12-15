import type { IncomingMessage, ServerResponse } from 'node:http'
import type { APIRequestContext } from '@playwright/test'
import { exportJWK, generateKeyPair, SignJWT } from 'jose'
import WebSocket from 'ws'
import { ensurePro } from './support/pro'
import { addKnabenIndexer, addS3Storage, downloadTorrent, expect, test } from './support/stream-fixtures'

const RELEASE = 'Airtrove.Left.Out.E2E.2026.1080p'

function serveOutside(req: IncomingMessage, res: ServerResponse) {
  const url = new URL(req.url ?? '/', 'http://outside')
  req.resume()
  if (url.pathname === '/knaben') {
    res.writeHead(200, { 'Content-Type': 'application/json' })
    return res.end(
      JSON.stringify({
        hits: [
          {
            id: 'left-out-e2e',
            title: RELEASE,
            hash: 'abcdefabcdefabcdefabcdefabcdefabcdefabcd',
            magnetUrl: 'magnet:?xt=urn:btih:abcdefabcdefabcdefabcdefabcdefabcdefabcd',
            bytes: 900,
            seeders: 10,
            peers: 10,
            categoryId: [2000000],
          },
        ],
      }),
    )
  }
  if (req.method === 'POST' && url.searchParams.has('uploads')) {
    res.writeHead(200, { 'Content-Type': 'application/xml' })
    return res.end('<InitiateMultipartUploadResult><UploadId>left-out</UploadId></InitiateMultipartUploadResult>')
  }
  if (req.method === 'PUT' && url.searchParams.has('partNumber')) {
    res.writeHead(200, { ETag: `"part-${url.searchParams.get('partNumber')}"` })
    return res.end()
  }
  if (req.method === 'POST' && url.searchParams.has('uploadId')) {
    res.writeHead(200, { 'Content-Type': 'application/xml' })
    return res.end('<CompleteMultipartUploadResult><ETag>"done"</ETag></CompleteMultipartUploadResult>')
  }
  res.writeHead(200).end()
}

async function connectScriptedNode(api: APIRequestContext, downloaderId: string) {
  const issued = await api.post(`/api/downloaders/${downloaderId}/join-codes`)
  expect(issued.status()).toBe(201)
  const { instanceUrl, joinCode } = (await issued.json()) as { instanceUrl: string; joinCode: string }
  const { privateKey, publicKey } = await generateKeyPair('EdDSA', { crv: 'Ed25519', extractable: true })
  const { kty, crv, x } = await exportJWK(publicKey)
  const jwk = { kty: kty as string, crv: crv as string, x: x as string }
  const proof = (method: string, url: string) =>
    new SignJWT({ htm: method, htu: url, jti: crypto.randomUUID(), iat: Math.floor(Date.now() / 1000) })
      .setProtectedHeader({ typ: 'dpop+jwt', alg: 'EdDSA', jwk })
      .sign(privateKey)
  const joinUrl = `${instanceUrl}/api/downloaders/joins`
  const joined = await api.post(joinUrl, {
    headers: { DPoP: await proof('POST', joinUrl) },
    data: { joinCode, nodePublicKey: jwk },
  })
  expect(joined.status(), await joined.text()).toBe(201)
  const sessionUrl = `${instanceUrl}/api/downloaders/${downloaderId}/session`
  const socket = new WebSocket(sessionUrl.replace(/^http/u, 'ws'), {
    headers: { DPoP: await proof('GET', sessionUrl) },
  })
  const messages: Array<Record<string, unknown>> = []
  socket.on('message', (data) => messages.push(JSON.parse(data.toString())))
  await new Promise((resolve, reject) => socket.once('open', resolve).once('error', reject))
  socket.send(JSON.stringify({ type: 'worker.hello', agentVersion: '2.0.0' }))
  const next = async (type: string) => {
    await expect.poll(() => messages.some((message) => message.type === type)).toBe(true)
    return messages.find((message) => message.type === type) as Record<string, string>
  }
  return { socket, next }
}

test('a download lists the files it left out, each with its reason in the member’s language [spec: downloads/tasks/left-out-files]', async ({
  page,
  stack,
  rig,
}) => {
  const api = page.request
  await ensurePro(page, stack.cloud)
  rig.defer(stack.outside.lend(serveOutside))
  const indexerId = await addKnabenIndexer(api, `${stack.outsideOrigin}/knaben`)
  rig.defer(() => api.delete(`/api/indexers/${indexerId}`))
  await addS3Storage(api, stack.outsideOrigin, 'Left out S3')
  const downloader = await api.post('/api/downloaders', {
    data: { description: 'Scripted node', kind: 'agent', credentials: {}, options: {}, enabled: true },
  })
  const downloaderId = ((await downloader.json()) as { id: string }).id
  rig.defer(() => api.delete(`/api/downloaders/${downloaderId}`))
  const node = await connectScriptedNode(api, downloaderId)
  rig.defer(() => node.socket.close())
  await node.next('hub.welcome')

  const downloadId = await downloadTorrent(api, downloaderId)
  const { uploadToken } = await node.next('task.assign')
  const auth = { Authorization: `Bearer ${uploadToken}` }
  const manifest = await api.put(`/api/downloads/${downloadId}/manifest`, {
    headers: auth,
    data: {
      files: [
        { path: `${RELEASE}/${RELEASE}.mkv`, sizeBytes: 6, fileIdx: 0 },
        { path: `${RELEASE}/Sample/sample.mkv`, sizeBytes: 3, fileIdx: 1 },
        { path: `${RELEASE}/${RELEASE}.nfo`, sizeBytes: 1, fileIdx: 2 },
      ],
    },
  })
  expect(manifest.status(), await manifest.text()).toBe(200)
  const [{ upload }] = (await manifest.json()).files as Array<{
    upload: { id: string; parts: Array<{ url: string }> }
  }>
  const part = await api.put(upload.parts[0]!.url, { data: 'abcdef' })
  const completed = await api.put(`/api/downloads/${downloadId}/uploads/${upload.id}/completion`, {
    headers: auth,
    data: { parts: [{ partNumber: 1, etag: part.headers().etag }] },
  })
  expect(completed.status(), await completed.text()).toBe(201)

  rig.defer(() => api.put('/api/account/interface-language', { data: { language: null } }))
  for (const [language, summary, sample, info] of [
    ['en-US', '2 files left out', 'A sample, trailer or extra', 'Not a media file of this kind'],
    ['zh-CN', '2 个文件未归档', '样片、预告或花絮文件', '不是这类作品的媒体文件'],
  ]) {
    await api.put('/api/account/interface-language', { data: { language } })
    await page.addInitScript((chosen) => window.localStorage.setItem('language', chosen), language)
    await page.goto('/downloads')
    await page.getByText(summary).click()
    const files = page.getByRole('list', { name: language === 'en-US' ? 'Files left out' : '未归档的文件' })
    await expect(files.getByRole('listitem')).toHaveCount(2)
    await expect(files.getByRole('listitem').filter({ hasText: `${RELEASE}/Sample/sample.mkv` })).toContainText(sample)
    await expect(files.getByRole('listitem').filter({ hasText: `${RELEASE}/${RELEASE}.nfo` })).toContainText(info)
  }
})
