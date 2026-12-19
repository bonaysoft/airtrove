import { createHash } from 'node:crypto'
import { upstream } from '@server/test-support/drive-request-upstream'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { baiduUpload } from './baidu-upload'

const token = 'private-access-token'
const partSize = 4 * 1024 * 1024
const bytes = new TextEncoder().encode('abc电影7')
const md5 = (data: Uint8Array) => createHash('md5').update(data).digest('hex')
const digest = md5(bytes)
const hashes = { md5: digest, prefixMd5: digest, partMd5: [digest], partSizeBytes: partSize }
const input = {
  parentId: '/Movies',
  name: '电影.mkv',
  objectKey: 'Movies/电影.mkv',
  totalBytes: bytes.length,
  partSizeBytes: partSize * 2,
  hashes,
}
const path = '/Movies/电影.mkv'
const pre = { errno: 0, return_type: 1, uploadid: 'N-123', block_list: [0] }
const locate = {
  error_code: 0,
  servers: [{ server: 'https://c10.pcs.baidu.com' }],
  bak_servers: [{ server: 'https://c.pcs.baidu.com' }],
}
const done = { errno: 0, path, size: bytes.length, fs_id: '9999000900800800800', isdir: 0 }
const form = (body: string) => Object.fromEntries(new URLSearchParams(body))
const stream = (data = bytes) => new Response(data).body!
const quoted = [{ partNumber: 1, etag: `"${digest}"` }]
let fixedLength: number

beforeEach(() => {
  vi.stubGlobal(
    'FixedLengthStream',
    class extends TransformStream<Uint8Array, Uint8Array> {
      constructor(length: number) {
        super()
        fixedLength = length
      }
    },
  )
})
afterEach(() => vi.unstubAllGlobals())

describe('Baidu Netdisk uploads', () => {
  it('[spec: cloud-drives/instant] keeps a top-level id when precreate omits info', async () => {
    const { context } = upstream(token, { errno: 0, return_type: 2, fs_id: done.fs_id })
    expect((await baiduUpload(context).start(input)).fileId).toBe(done.fs_id)
  })
  it('[spec: cloud-drives/instant] sends the whole, 256 KiB prefix and 4 MiB block digests to precreate and skips confirmed hits', async () => {
    const { context, calls } = upstream(token, { errno: 0, return_type: 2, info: done })
    const uploader = baiduUpload(context)
    expect(await uploader.start(input)).toEqual({ instant: true, state: null, resultEtag: digest, fileId: done.fs_id })
    expect(calls).toHaveLength(1)
    expect(calls[0].method).toBe('POST')
    expect(calls[0].url.href).toBe(`https://pan.baidu.com/rest/2.0/xpan/file?method=precreate&access_token=${token}`)
    expect(calls[0].headers.has('cookie')).toBe(false)
    expect(form(calls[0].body)).toEqual({
      path,
      size: String(bytes.length),
      isdir: '0',
      rtype: '0',
      autoinit: '1',
      'content-md5': digest,
      'slice-md5': digest,
      block_list: JSON.stringify([digest]),
    })
  })

  it('[spec: cloud-drives/instant] finalizes reusable blocks before reporting a hit, and never treats refusal as success', async () => {
    const reusable = { ...pre, block_list: [] }
    const { context, calls } = upstream(token, reusable, done, reusable, { errno: -8 })
    const uploader = baiduUpload(context)
    expect((await uploader.start(input)).instant).toBe(true)
    await expect(uploader.start(input)).rejects.toMatchObject({ reason: 'conflict' })
    expect(calls.map((c) => c.url.searchParams.get('method'))).toEqual(['precreate', 'create', 'precreate', 'create'])
    expect(form(calls[1].body)).toEqual({
      path,
      isdir: '0',
      size: String(bytes.length),
      rtype: '0',
      uploadid: 'N-123',
      block_list: JSON.stringify([digest]),
    })
  })

  it('[spec: cloud-drives/instant] rejects invalid node evidence, malformed precreate results and provider errors', async () => {
    const { context, calls } = upstream(
      token,
      { errno: -6, return_type: 2 },
      { errno: 0, need_vcode: 1, return_type: 2 },
      { errno: 0, return_type: 3 },
      { ...pre, block_list: [1] },
      { ...pre, block_list: [0, 0] },
      { ...pre, uploadid: '' },
    )
    const uploader = baiduUpload(context)
    for (const changes of [
      { prefixMd5: undefined },
      { partSizeBytes: partSize * 2 },
      { partMd5: [digest, digest] },
      { md5: 'invalid' },
    ]) {
      await expect(uploader.start({ ...input, hashes: { ...hashes, ...changes } })).rejects.toMatchObject({
        reason: 'invalid',
      })
    }
    expect(calls).toHaveLength(0)
    for (const reason of ['authorization', 'rejected', 'invalid', 'invalid', 'invalid', 'invalid'])
      await expect(uploader.start(input)).rejects.toMatchObject({ reason })
  })

  it('[spec: cloud-drives/instant] [spec: cloud-drives/uploads] sends one multipart file to the located PCS origin on a miss and verifies quoted ETags before create', async () => {
    const { context, calls } = upstream(
      token,
      { ...pre, upload_url: 'https://bad.test' },
      locate,
      { md5: digest, request_id: 42 },
      done,
    )
    const uploader = baiduUpload(context)
    expect(uploader.grants).toBeUndefined()
    const result = await uploader.start(input)
    expect(result.instant).toBeUndefined()
    expect(result.partSizeBytes).toBe(partSize)
    expect(JSON.stringify(result.state)).not.toContain('private')
    const state = JSON.parse(JSON.stringify(result.state))
    expect(await uploader.sendPart!({ ...state, url: 'https://bad.test' }, 1, stream(), bytes.length)).toBe(digest)
    const located = calls[1]
    expect(located.url.origin).toBe('https://d.pcs.baidu.com')
    expect(located.url.pathname).toBe('/rest/2.0/pcs/file')
    expect(located.method).toBe('GET')
    expect(Object.fromEntries(located.url.searchParams)).toEqual({
      method: 'locateupload',
      appid: '250528',
      path,
      uploadid: 'N-123',
      upload_version: '2.0',
    })
    expect(located.headers.has('cookie')).toBe(false)
    const part = calls[2]
    expect(part.url.origin).toBe('https://c10.pcs.baidu.com')
    expect(part.url.pathname).toBe('/rest/2.0/pcs/superfile2')
    expect(Object.fromEntries(part.url.searchParams)).toEqual({
      method: 'upload',
      access_token: token,
      type: 'tmpfile',
      path,
      uploadid: 'N-123',
      partseq: '0',
    })
    expect(part.method).toBe('POST')
    expect(part.redirect).toBe('manual')
    expect(part.headers.has('cookie')).toBe(false)
    const type = part.headers.get('content-type')
    expect(type).toMatch(/^multipart\/form-data; boundary=[\w-]+$/)
    const boundary = type!.split('=')[1]
    expect(part.body).toBe(
      `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="file"\r\nContent-Type: application/octet-stream\r\n\r\nabc电影7\r\n--${boundary}--\r\n`,
    )
    expect(new TextEncoder().encode(part.body).length).toBe(fixedLength)
    expect(await uploader.complete(state, quoted)).toEqual({ resultEtag: digest, fileId: done.fs_id })
    expect(calls[3].url.searchParams.get('method')).toBe('create')
    expect(form(calls[3].body)).toEqual({
      path,
      isdir: '0',
      size: String(bytes.length),
      rtype: '0',
      uploadid: 'N-123',
      block_list: JSON.stringify([digest]),
    })
  })

  it('[spec: cloud-drives/uploads] falls back to the fixed PCS origin when the upload locator fails or offers no trusted server', async () => {
    for (const reply of [
      { error_code: 31023 },
      { error_code: 0, servers: [{ server: 'https://evil.test' }, { server: 'http://c10.pcs.baidu.com' }] },
      new Response('unavailable', { status: 500 }),
    ]) {
      const { context, calls } = upstream(token, pre, reply, { md5: digest })
      const uploader = baiduUpload(context)
      const { state } = await uploader.start(input)
      expect(await uploader.sendPart!(state, 1, stream(), bytes.length)).toBe(digest)
      expect(calls[2].url.origin).toBe('https://d.pcs.baidu.com')
    }
    const { context, calls } = upstream(
      token,
      pre,
      {
        error_code: 0,
        servers: [{ server: 'https://evil.test' }],
        bak_servers: [{ server: 'https://c.pcs.baidu.com' }],
      },
      { md5: digest },
    )
    const uploader = baiduUpload(context)
    const { state } = await uploader.start(input)
    await uploader.sendPart!(state, 1, stream(), bytes.length)
    expect(calls[2].url.origin).toBe('https://c.pcs.baidu.com')
  })

  it('[spec: cloud-drives/uploads] [spec: cloud-drives/stream] starts forwarding before the node finishes and preserves non-text bytes', async () => {
    const payload = Uint8Array.of(0, 255, 13, 10, 91, 98, 231, 0, 242, 128)
    const hash = md5(payload)
    const { context } = upstream(token, pre, locate)
    const uploader = baiduUpload(context)
    const { state } = await uploader.start({
      ...input,
      hashes: { ...hashes, md5: hash, prefixMd5: hash, partMd5: [hash] },
      totalBytes: payload.length,
    })
    let incoming: ReadableStreamDefaultController<Uint8Array>
    const src = new ReadableStream<Uint8Array>({
      start(c) {
        incoming = c
        c.enqueue(payload.slice(0, 3))
      },
    })
    const chunks: Uint8Array[] = []
    context.fetch = async (_url, init) => {
      const reader = (init!.body as ReadableStream<Uint8Array>).getReader()
      for (;;) {
        const { value, done } = await reader.read()
        if (done) break
        chunks.push(value)
        if (chunks.length === 2) {
          incoming.enqueue(payload.slice(3))
          incoming.close()
        }
      }
      return Response.json({ md5: hash })
    }
    expect(await uploader.sendPart!(state, 1, src, payload.length)).toBe(hash)
    expect(chunks[1]).toEqual(payload.slice(0, 3))
    expect(chunks[2]).toEqual(payload.slice(3))
    expect(chunks.reduce((n, chunk) => n + chunk.byteLength, 0)).toBe(fixedLength)
  })

  it('[spec: cloud-drives/uploads] keeps a full miss compact and refuses a zero-length part past the final block', async () => {
    const first = new Uint8Array(partSize)
    const blockMd5 = md5(first)
    const blocks = [blockMd5, blockMd5]
    const { context, calls } = upstream(token, { ...pre, block_list: [1, 0] }, locate, { md5: blocks[0] })
    const uploader = baiduUpload(context)
    const result = await uploader.start({
      ...input,
      totalBytes: 2 * partSize,
      hashes: {
        partSizeBytes: partSize,
        md5: createHash('md5').update(first).update(first).digest('hex'),
        prefixMd5: md5(first.subarray(0, 256 * 1024)),
        partMd5: blocks,
      },
    })
    expect(result.uploadedParts).toBeUndefined()
    expect(result.state).not.toHaveProperty('required')
    expect(result.state).toMatchObject({
      manifest: createHash('sha256').update(blocks[0]).update(blocks[1]).digest('hex'),
    })
    const saved = JSON.parse(JSON.stringify(result.state))
    for (const manifest of [`!${saved.manifest}`, `${saved.manifest}!`]) {
      const body = new Response(bytes)
      await expect(uploader.sendPart!({ ...saved, manifest }, 1, body.body!, partSize)).rejects.toMatchObject({
        reason: 'invalid',
      })
      expect(body.bodyUsed).toBe(false)
    }
    const empty = new Response(new Uint8Array())
    await expect(uploader.sendPart!(result.state, 3, empty.body!, 0)).rejects.toMatchObject({ reason: 'invalid' })
    expect(empty.bodyUsed).toBe(false)
    expect(calls).toHaveLength(2)
    await expect(uploader.sendPart!(result.state, 1, stream(first), partSize)).resolves.toBe(blocks[0])
    expect(calls[2].url.searchParams.get('partseq')).toBe('0')
  })

  it('[spec: cloud-drives/uploads] [spec: cloud-drives/instant] uploads only missing blocks and commits verified MD5s in original order', async () => {
    const first = new Uint8Array(partSize)
    const blocks = [md5(first), digest]
    const totalBytes = partSize + bytes.length
    const full = createHash('md5').update(first).update(bytes).digest('hex')
    const { context, calls } = upstream(
      token,
      { ...pre, block_list: [1] },
      locate,
      { errno: 0, md5: digest },
      { ...done, size: totalBytes },
    )
    const uploader = baiduUpload(context)
    const { state, uploadedParts } = await uploader.start({
      ...input,
      totalBytes,
      hashes: { ...hashes, md5: full, prefixMd5: md5(first.slice(0, 256 * 1024)), partMd5: blocks },
    })
    expect(uploadedParts).toEqual([{ partNumber: 1, etag: `"${blocks[0]}"` }])
    const body = new Response(first)
    await expect(uploader.sendPart!(state, 1, body.body!, partSize)).rejects.toMatchObject({ reason: 'invalid' })
    expect(body.bodyUsed).toBe(false)
    expect(body.body!.locked).toBe(false)
    expect(calls).toHaveLength(2)
    const supplied = await uploader.sendPart!(state, 2, stream(), bytes.length)
    expect(supplied).toBe(digest)
    expect(calls[2].url.searchParams.get('partseq')).toBe('1')
    const parts = [{ partNumber: 2, etag: supplied }, ...uploadedParts!]
    expect(await uploader.complete(state, parts)).toEqual({ resultEtag: full, fileId: done.fs_id })
    expect(form(calls[3].body).block_list).toBe(JSON.stringify(blocks))
  })

  it('[spec: cloud-drives/uploads] [spec: cloud-drives/stream] rejects wrong indexes, short, long, corrupt and refused parts without leaking sign-in', async () => {
    const { context, calls } = upstream(
      token,
      pre,
      locate,
      { md5: md5(bytes.slice(1)) },
      { md5: md5(new Uint8Array(bytes.length + 1)) },
      { md5: '0'.repeat(32) },
      { error_code: 111, error_msg: token },
      { error_code: 31034, error_msg: token },
      new Error(token),
      new Response(null, { status: 302, headers: { Location: 'https://bad.test' } }),
    )
    const uploader = baiduUpload(context)
    const { state } = await uploader.start(input)
    for (const [part, size] of [
      [0, bytes.length],
      [2, bytes.length],
      [1, bytes.length + 1],
    ]) {
      await expect(uploader.sendPart!(state, part, stream(), size)).rejects.toMatchObject({ reason: 'invalid' })
    }
    expect(calls).toHaveLength(2)
    for (const data of [bytes.slice(1), new Uint8Array(bytes.length + 1)]) {
      await expect(uploader.sendPart!(state, 1, stream(data), bytes.length)).rejects.toMatchObject({
        name: 'DriveError',
        reason: 'invalid',
      })
    }
    for (const reason of ['rejected', 'authorization', 'rejected', 'unavailable', 'rejected']) {
      const error = await uploader.sendPart!(state, 1, stream(), bytes.length).catch((e) => e)
      expect(error).toMatchObject({ name: 'DriveError', reason })
      expect(String(error)).not.toContain(token)
      expect(error.cause).toBeUndefined()
    }
    expect(calls.every((c) => c.redirect === 'manual')).toBe(true)
  })

  it('[spec: cloud-drives/stream] cancels the source on the first oversized chunk without waiting for the end of the part', async () => {
    const { context } = upstream(token, pre, locate)
    const uploader = baiduUpload(context)
    const { state } = await uploader.start(input)
    const cancel = vi.fn()
    const source = new ReadableStream<Uint8Array>(
      {
        start(controller) {
          controller.enqueue(bytes)
          controller.enqueue(Uint8Array.of(42))
        },
        pull(controller) {
          controller.close()
        },
        cancel,
      },
      { highWaterMark: 0 },
    )
    await expect(uploader.sendPart!(state, 1, source, bytes.length)).rejects.toMatchObject({ reason: 'invalid' })
    expect(cancel).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ reason: 'invalid' }))
  })

  it('[spec: cloud-drives/stream] cancels an unfinished body when PCS rejects the account before consuming the upload', async () => {
    const { context } = upstream(token, pre, locate)
    const uploader = baiduUpload(context)
    const { state } = await uploader.start(input)
    const cancelled = vi.fn()
    const unfinished = new ReadableStream<Uint8Array>({ cancel: cancelled })
    context.fetch = async () => Response.json({ error_code: 111, error_msg: token })
    await expect(uploader.sendPart!(state, 1, unfinished, bytes.length)).rejects.toMatchObject({
      reason: 'authorization',
    })
    await vi.waitFor(() => expect(cancelled).toHaveBeenCalledOnce())
  })

  it('[spec: cloud-drives/stream] sanitizes a failing input stream and never creates a file from it', async () => {
    const { context, calls } = upstream(token, pre, locate)
    const uploader = baiduUpload(context)
    const { state } = await uploader.start(input)
    const failed = new ReadableStream<Uint8Array>({
      start(c) {
        c.error(new Error(token))
      },
    })
    const error = await uploader.sendPart!(state, 1, failed, bytes.length).catch((e) => e)
    expect(error).toMatchObject({ name: 'DriveError', reason: 'unavailable' })
    expect(String(error)).not.toContain(token)
    expect(calls).toHaveLength(2)
  })

  it('[spec: cloud-drives/uploads] rejects incomplete or changed manifests and never finalizes abandoned blocks or deletes a namesake', async () => {
    const { context, calls } = upstream(
      token,
      pre,
      locate,
      { ...done, size: 7 },
      { ...done, path: '/elsewhere' },
      { errno: -8 },
    )
    const uploader = baiduUpload(context)
    const { state } = await uploader.start(input)
    for (const parts of [
      [],
      [{ partNumber: 2, etag: digest }],
      [{ partNumber: 1, etag: '0'.repeat(32) }],
      [{ partNumber: 1, etag: '"invalid"' }],
      [{ partNumber: 1, etag: `${digest[0]}"${digest.slice(1)}"` }],
      [{ partNumber: 1, etag: `"${digest.slice(0, -1)}"${digest.at(-1)}` }],
    ]) {
      await expect(uploader.complete(state, parts)).rejects.toMatchObject({ reason: 'invalid' })
    }
    const restored = { ...JSON.parse(JSON.stringify(state)), totalBytes: partSize + 1 }
    await expect(uploader.complete(restored, quoted)).rejects.toMatchObject({ reason: 'invalid' })
    expect(uploader.abort).toBeUndefined()
    expect(calls).toHaveLength(2)
    for (const reason of ['invalid', 'invalid', 'conflict']) {
      await expect(uploader.complete(state, quoted)).rejects.toMatchObject({ reason })
    }
  })
})
