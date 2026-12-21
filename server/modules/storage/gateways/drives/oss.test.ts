import { createHmac } from 'node:crypto'
import { expect, it, vi } from 'vitest'
import { abortOss, completeOss, ossGrants, startOss } from './oss'

const input = {
  bucket: 'bucket',
  endpoint: 'https://oss-cn-shenzhen.aliyuncs.com/',
  key: 'v/文 字',
  accessKeyId: 'id',
  accessKeySecret: 'temporary secret',
  securityToken: 'token',
}
const state = { ...input, uploadId: 'upload' }
const xml = '<InitiateMultipartUploadResult><UploadId>upload</UploadId></InitiateMultipartUploadResult>'
const parts = [{ partNumber: 1, etag: '"ABC"' }]

it('[spec: cloud-drives/uploads] signs each OSS operation and exposes only a single-part signature to the node', async () => {
  const request = vi.fn(async (_url: RequestInfo | URL, _init?: RequestInit) => new Response(xml))
  const started = await startOss(request, { ...input, sequential: true })
  expect(started).toEqual({ ...state, sequential: true })
  expect(request.mock.calls[0][0]).toBe(
    'https://bucket.oss-cn-shenzhen.aliyuncs.com/v/%E6%96%87%20%E5%AD%97?sequential&uploads',
  )
  expect(request.mock.calls[0][1]?.headers).toMatchObject({ 'Content-Type': 'application/octet-stream' })
  const [one, two] = await ossGrants(started, [1, 2])
  expect(one.url).toBe(
    'https://bucket.oss-cn-shenzhen.aliyuncs.com/v/%E6%96%87%20%E5%AD%97?partNumber=1&uploadId=upload',
  )
  expect(JSON.stringify(one)).not.toContain(input.accessKeySecret)
  const signature = createHmac('sha1', input.accessKeySecret)
    .update(
      `PUT\n\napplication/octet-stream\n${one.headers?.Date}\nx-oss-security-token:token\n/bucket/v/文 字?partNumber=1&uploadId=upload`,
    )
    .digest('base64')
  expect(one.headers).toEqual({
    'x-oss-security-token': 'token',
    Date: expect.any(String),
    'Content-Type': 'application/octet-stream',
    Authorization: `OSS id:${signature}`,
  })
  expect(two.headers?.Authorization).not.toBe(one.headers?.Authorization)
  expect(one.expiresAt).toBeGreaterThan(Date.now() + 600000)
  request.mockResolvedValueOnce(
    new Response('<CompleteMultipartUploadResult><ETag>&quot;done&quot;</ETag></CompleteMultipartUploadResult>'),
  )
  expect(await completeOss(request, started, [{ partNumber: 2, etag: 'DEF' }, ...parts])).toEqual({
    resultEtag: '"done"',
  })
  expect(request.mock.calls[1][1]?.body).toBe(
    '<CompleteMultipartUpload><Part><PartNumber>1</PartNumber><ETag>"ABC"</ETag></Part><Part><PartNumber>2</PartNumber><ETag>"DEF"</ETag></Part></CompleteMultipartUpload>',
  )
  request.mockResolvedValueOnce(new Response(null, { status: 404 }))
  await abortOss(request, started)
  expect(request.mock.calls[2][1]).toMatchObject({ method: 'DELETE', redirect: 'manual' })
})
it('signs callbacks on completion and checks their result', async () => {
  const request = vi.fn(async (_url: RequestInfo | URL, _init?: RequestInit) => Response.json({ state: true }))
  const callback = { ...state, callback: 'body', callbackVar: 'vars', endpoint: 'bucket.mypikpak.com' }
  const parse = vi.fn(() => ({ fileId: '42' }))
  expect(await completeOss(request, callback, parts, parse)).toEqual({ fileId: '42' })
  expect(parse).toHaveBeenCalledWith('{"state":true}')
  expect(request.mock.calls[0][1]?.headers).toMatchObject({
    'x-oss-callback': btoa('body'),
    'x-oss-callback-var': btoa('vars'),
  })
  expect(request.mock.calls[0][0]).toContain('https://bucket.mypikpak.com/')
  const headers = new Headers(request.mock.calls[0][1]?.headers)
  const value = [
    'POST',
    '',
    'application/xml',
    headers.get('Date'),
    'x-oss-callback:Ym9keQ==',
    'x-oss-callback-var:dmFycw==',
    'x-oss-security-token:token',
    '/bucket/v/文 字?uploadId=upload',
  ].join('\n')
  expect(headers.get('Content-Type')).toBe('application/xml')
  expect(headers.get('Authorization')).toBe(
    `OSS id:${createHmac('sha1', input.accessKeySecret).update(value).digest('base64')}`,
  )
  await expect(completeOss(request, callback, parts)).rejects.toMatchObject({ reason: 'invalid' })
})
it('refuses redirects, errors inside a successful response, unexpected hosts and malformed values', async () => {
  const request = vi.fn(async () => new Response('<Error/>'))
  for (const patch of [
    { key: 'a/../b' },
    { key: 'a//b' },
    { key: 'a/./b' },
    { endpoint: 'oss-cn-beijing.aliyuncs.com/path' },
    { endpoint: 'oss-https://cn-beijing.aliyuncs.com' },
    { endpoint: 'oss-cn-bei/jing.aliyuncs.com' },
    { endpoint: 'xxoss-cn-beijing.aliyuncs.com' },
    { endpoint: 'oss-cn-beijing.aliyuncs.com.bad.test' },
    { bucket: 'BAD' },
    { securityToken: 'token\nother' },
  ]) {
    await expect(startOss(request, { ...input, ...patch })).rejects.toMatchObject({ reason: 'invalid' })
  }
  for (const invalid of [[], [{ partNumber: 1, etag: '<tag>' }], [{ partNumber: 2, etag: '1' }]])
    await expect(completeOss(request, state, invalid)).rejects.toMatchObject({ reason: 'invalid' })
  for (const etag of ['a"b', '"a"b"', '<ABC', 'ABC>', 'ab"cd', 'ab"cd"']) {
    await expect(completeOss(request, state, [{ partNumber: 1, etag }])).rejects.toMatchObject({ reason: 'invalid' })
  }
  expect(request).not.toHaveBeenCalled()
  request.mockResolvedValueOnce(new Response('<xml/>'))
  await expect(startOss(request, input)).rejects.toMatchObject({ reason: 'invalid' })
  request.mockResolvedValueOnce(new Response(null, { status: 404 }))
  await expect(startOss(request, input)).rejects.toMatchObject({ reason: 'rejected' })
  await expect(startOss(request, input)).rejects.toMatchObject({ reason: 'rejected' })
  request.mockResolvedValueOnce(new Response('missing etag'))
  await expect(completeOss(request, state, parts)).rejects.toMatchObject({ reason: 'invalid' })
  request.mockResolvedValueOnce(new Response(null, { status: 307 }))
  await expect(abortOss(request, state)).rejects.toMatchObject({ reason: 'rejected' })
})
it('[spec: cloud-drives/uploads] signs a Guangya storage endpoint with the bucket in the signed resource', async () => {
  const request = vi.fn(async (_url: RequestInfo | URL, _init?: RequestInit) => new Response(xml))
  const guangya = { ...input, bucket: 'vip-lixian-04', endpoint: 'guangyapan.com' }
  const started = await startOss(request, guangya)
  expect(started).toEqual({ ...guangya, uploadId: 'upload' })
  expect(request.mock.calls[0][0]).toBe('https://vip-lixian-04.guangyapan.com/v/%E6%96%87%20%E5%AD%97?uploads')
  const [grant] = await ossGrants(started, [1])
  expect(grant.url).toBe('https://vip-lixian-04.guangyapan.com/v/%E6%96%87%20%E5%AD%97?partNumber=1&uploadId=upload')
  const headers = new Headers(grant.headers)
  const value = [
    'PUT',
    '',
    'application/octet-stream',
    headers.get('Date'),
    'x-oss-security-token:token',
    '/vip-lixian-04/v/文 字?partNumber=1&uploadId=upload',
  ].join('\n')
  expect(headers.get('Authorization')).toBe(
    `OSS id:${createHmac('sha1', input.accessKeySecret).update(value).digest('base64')}`,
  )
})
it('refuses a foreign host that only resembles the Guangya storage domain', async () => {
  const request = vi.fn(async () => new Response(xml))
  for (const endpoint of [
    'guangyapan.com.bad.test',
    'evilguangyapan.com',
    'guangyapan.com.cn',
    'guangyapan.com/path',
  ]) {
    await expect(startOss(request, { ...input, endpoint })).rejects.toMatchObject({ reason: 'invalid' })
  }
  expect(request).not.toHaveBeenCalled()
})
