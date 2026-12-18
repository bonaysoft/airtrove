import { Buffer } from 'node:buffer'
import { input, MiB, movie, upstream } from '@server/test-support/guangya-mobile-pan123-tianyi-fixtures'
import { afterEach, expect, it, vi } from 'vitest'
import { mobileDrive, mobileStorageGateway, mobileUpload } from './mobile'

const app = {
  kind: 'mobile' as const,
  clientId: 'my-app',
  clientSecret: 'private-secret',
  appKey: 'public-key',
  redirectUri: 'https://airtrove.test/admin/storages',
}
const auth = mobileStorageGateway.deviceAuth!
const credential = JSON.stringify({
  clientId: app.clientId,
  clientSecret: app.clientSecret,
  deviceId: 'device',
  token: 'private-token',
})
const reply = (body: string) => `<result resultCode="0">${body}</result>`
const link = 'https://upload.yun.139.com/storageWeb/servlet/pcUploadFile?code=task'
const start = (need: string, url = link) =>
  reply(
    `<uploadResult><uploadTaskID>task</uploadTaskID><redirectionUrl>${url}</redirectionUrl><newContentIDList><newContent><contentID>42</contentID><contentName>Film.mkv</contentName><isNeedUpload>${need}</isNeedUpload></newContent></newContentIDList></uploadResult>`,
  )
afterEach(() => vi.unstubAllGlobals())
it('[spec: cloud-drives/device] exchanges the official UUID and refreshes only before expiry', async () => {
  const { state, verificationUrl } = await auth.start(app)
  expect(Buffer.from(state.deviceCode, 'base64').toString()).toMatch(/^my-app_\d{20}$/u)
  const url = new URL(verificationUrl!)
  expect(url.origin).toBe('https://miniapp.yun.139.com')
  expect(url.hash.endsWith(`redirectUrl=${encodeURIComponent(app.redirectUri)}`)).toBe(true)
  expect(url.href).not.toContain('private-secret')
  expect(Object.fromEntries(new URLSearchParams(url.hash.split('?')[1]))).toEqual({
    appId: 'my-app',
    appKey: 'public-key',
    uuid: state.deviceCode,
    deviceId: state.deviceId,
    channelId: '10002',
    pageType: '0',
    appTitle: 'Airtrove',
    version: '1.0',
    redirectUrl: app.redirectUri,
  })
  const { context, calls } = upstream(
    '',
    { code: 0, data: { uuid: state.deviceCode, accesstoken: 'first-token', expiresIn: 720 } },
    { code: 0, data: { accesstoken: 'second', expiresIn: 720 } },
    { code: 0, data: { uuid: 'other', accesstoken: 'wrong', expiresIn: 720 } },
  )
  vi.stubGlobal('fetch', context.fetch)
  const now = Date.now()
  const grant = await auth.check(app, state)
  if (typeof grant === 'string' || !grant.refreshToken) throw new Error('missing grant')
  expect(grant.expiresAt).toBeGreaterThanOrEqual(now + 720 * 3600000)
  expect(await auth.refresh(app, grant.refreshToken)).toEqual(grant)
  expect(calls).toHaveLength(1)
  expect(calls[0].url.pathname).toBe('/open-mpplatform/oauth2/accessToken1')
  expect(JSON.parse(calls[0].body)).toEqual({ uuid: state.deviceCode })
  const next = await auth.refresh(app, JSON.stringify({ ...JSON.parse(grant.refreshToken), expiresAt: now }))
  expect(JSON.parse(next.accessToken)).toMatchObject({ token: 'second', deviceId: state.deviceId })
  expect(calls[1].url.pathname).toBe('/open-mpplatform/oauth2/refreshToken')
  expect(JSON.parse(calls[1].body)).toEqual({
    appId: 'my-app',
    appSecret: 'private-secret',
    refreshToken: 'first-token',
  })
  await expect(auth.check(app, state)).rejects.toMatchObject({ reason: 'authorization' })
  await expect(auth.start({ ...app, appKey: '' })).rejects.toMatchObject({ reason: 'authorization' })
})
it('[spec: cloud-drives/providers] restricts listings to the app folder, escapes XML names and verifies download origins', async () => {
  const { context, calls } = upstream(
    credential,
    { code: 0, data: { exist: true, appFileId: 'root-id' } },
    reply(
      '<getDiskResult><nodeCount>3</nodeCount><catalogList><catalogInfo><catalogID>1</catalogID><catalogName>A &amp; B</catalogName></catalogInfo></catalogList><contentList><contentInfo><contentID>42</contentID><contentName>Film.mkv</contentName><contentSize>75</contentSize><digest>' +
        input.hashes.md5.toUpperCase() +
        '</digest></contentInfo></contentList></getDiskResult>',
    ),
    reply(
      '<getDiskResult><nodeCount>3</nodeCount><contentList><contentInfo><contentID>43</contentID><contentName>Two</contentName><contentSize>0</contentSize></contentInfo></contentList></getDiskResult>',
    ),
    reply('<catalogInfo><catalogID>2</catalogID></catalogInfo>'),
    reply(`<String>${link}</String>`),
    reply('<String>https://evil.test</String>'),
  )
  const drive = mobileDrive(context)
  expect(await drive.list('/', null)).toEqual({
    items: [
      { id: '1', name: 'A & B', folder: true, sizeBytes: 0 },
      {
        id: '42',
        name: 'Film.mkv',
        sizeBytes: 75,
        folder: false,
        digest: { algorithm: 'md5', value: input.hashes.md5 },
      },
    ],
    next: '3',
  })
  expect((await drive.list('/', '3')).next).toBeNull()
  expect(calls[1].body).toContain('<catalogID>root-id</catalogID>')
  expect(calls[2].body).toContain('<startNumber>3</startNumber>')
  expect(await drive.createFolder('1', '<&>')).toBe('2')
  expect(calls[3].body).toContain('&lt;&amp;&gt;')
  expect(await drive.download(movie)).toEqual({ url: link, headers: {}, getOnly: true })
  await expect(drive.download(movie)).rejects.toMatchObject({ reason: 'invalid' })
  for (const call of calls) {
    expect(call.headers.get('secretkey')).toBe('private-secret')
    expect(call.headers.get('accesstoken')).toBe('private-token')
    expect(call.headers.get('channelid')).toBe('10002')
    expect(call.redirect).toBe('manual')
  }
})
it.each(['0', '2'])('[spec: cloud-drives/instant] submits uppercase MD5 for reuse %s', async (need) => {
  const { context, calls } = upstream(credential, start(need))
  expect(await mobileUpload(context).start(input)).toEqual({
    instant: true,
    state: null,
    fileId: '42',
    resultEtag: input.hashes.md5,
  })
  expect(calls[0].body).toContain(`<digest>${input.hashes.md5.toUpperCase()}</digest>`)
  expect(calls[0].body).toContain('<operation>3</operation>')
})
it('[spec: cloud-drives/uploads] delegates ordered POST ranges and checks the final file identity', async () => {
  const writer = mobileUpload(upstream(credential, start('1')).context)
  const { state } = await writer.start({ ...input, totalBytes: MiB + 13 })
  const parts = await writer.grants!(state, [1, 2])
  expect(JSON.stringify(parts)).not.toContain('private')
  expect(parts[0]).toMatchObject({
    partNumber: 1,
    method: 'POST',
    url: link,
    responseCheck: 'xml-result-code',
    headers: { Range: `bytes=0-${MiB - 1}`, rangeType: '1', contentSize: String(MiB), uploadtaskID: 'task' },
  })
  expect(parts[1].headers).toMatchObject({
    Range: `bytes=${MiB}-${MiB + 12}`,
    rangeType: '2',
    contentSize: String(MiB + 13),
  })
  expect(await writer.complete(state, [])).toEqual({ fileId: '42' })
  await expect(writer.grants!(state, [3])).rejects.toMatchObject({ reason: 'invalid' })
})
it('[spec: cloud-drives/uploads] rejects incomplete or ambiguous replies, invalid links, and renamed files', async () => {
  for (const response of [
    '<result resultCode="1"/>',
    '<!DOCTYPE result><result/>',
    'bad',
    reply('<uploadResult/>'),
    start('4'),
    start('1', `${link}private-secret`),
    start('0').replace('Film', 'Other'),
    '<a>'.repeat(24),
  ]) {
    await expect(mobileUpload(upstream(credential, response).context).start(input)).rejects.toThrow()
  }
  await expect(
    mobileDrive(upstream(credential, reply('<getDiskResult><nodeCount>1</nodeCount></getDiskResult>')).context).list(
      '1',
      null,
    ),
  ).rejects.toMatchObject({ reason: 'invalid' })
})
