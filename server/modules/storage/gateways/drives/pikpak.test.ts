import { describe, expect, it, vi } from 'vitest'
import { type DriveContext, DriveError, SaveUnconfirmedError } from './client'
import { pikpakDrive } from './pikpak'
import { pikpakUpload } from './pikpak-upload'

const drive = pikpakDrive
const upload = pikpakUpload
const credential = 'pikpak-pat'
const api = 'https://api-drive.mypikpak.com'
const cdn = 'dl.mypikpak.net'
const folder = { id: 'A', name: 'Library', kind: 'drive#folder' }
const film = {
  id: '9876543210987654321000123456',
  name: 'Film.mkv',
  kind: 'drive#file',
  size: '5412345678',
  hash: 'revision-1',
}
const entry = {
  id: film.id,
  name: film.name,
  folder: false,
  sizeBytes: 5412345678,
  revision: 'revision-1',
  digest: { algorithm: 'gcid' as const, value: film.hash },
}
const share = { share_status: 'OK', share_id: 'link', files: [film] }
const finished = 'PHASE_TYPE_COMPLETE'
const running = 'PHASE_TYPE_RUNNING'

function requests(credential: string, ...answers: unknown[]) {
  const calls: { url: URL; method: string; headers: Headers; body: string; redirect: RequestRedirect | undefined }[] =
    []
  const context: DriveContext = {
    credential,
    bucket: '',
    async fetch(input, init) {
      calls.push({
        url: new URL(String(input)),
        method: init?.method ?? 'GET',
        headers: new Headers(init?.headers),
        body: String(init?.body ?? ''),
        redirect: init?.redirect,
      })
      const next = answers.shift()
      if (next instanceof Error) throw next
      return next instanceof Response ? next : Response.json(next)
    },
  }
  return { context, calls }
}

async function timed<T>(run: () => Promise<T>, elapsed: number) {
  vi.useFakeTimers({ now: 0 })
  try {
    const [value] = await Promise.all([run(), vi.runAllTimersAsync()])
    expect(Date.now()).toBe(elapsed)
    return value
  } finally {
    vi.useRealTimers()
  }
}

async function refused(result: Promise<unknown>, reason: DriveError['reason']) {
  const error = await result.catch((error: unknown) => error)
  expect(error).toBeInstanceOf(DriveError)
  expect(error).toMatchObject({ reason, message: new DriveError(reason).message })
  expect(JSON.stringify(error)).toEqual(JSON.stringify(new DriveError(reason)))
}

describe('PikPak', () => {
  const auth = credential
  const origin = `${api}/drive/v1`

  it('[spec: cloud-drives/providers] lists only finished items, creates the destination, renames and plays by exact id', async () => {
    const url = `https://${cdn}/video?signature=signed`
    const { context, calls } = requests(
      ` ${credential} `,
      { files: [folder, { ...film, phase: running }, { ...film, trashed: true }], next_page_token: 'next/+' },
      { files: [{ ...film, phase: finished }], next_page_token: '' },
      { file: { ...folder, id: 'B', name: 'Movies' } },
      { id: film.id, name: 'New.mkv' },
      { id: film.id, web_content_link: url, phase: finished },
    )
    const client = drive(context)
    expect(client.rootId.trim()).not.toBe('')
    const first = await client.list(client.rootId, null)
    expect(first).toEqual({ items: [{ id: 'A', name: 'Library', folder: true, sizeBytes: 0 }], next: 'next/+' })
    const next = await client.list('A', first.next)
    expect(next).toEqual({ items: [entry], next: null })
    expect(await client.createFolder('A', 'Movies')).toBe('B')
    await client.rename(next.items[0], 'New.mkv')
    expect(await client.download(next.items[0])).toEqual({ url, headers: {}, getOnly: true })
    expect(calls.map((c) => [c.method, c.url.origin + c.url.pathname])).toEqual([
      ['GET', `${origin}/files`],
      ['GET', `${origin}/files`],
      ['POST', `${origin}/files`],
      ['PATCH', `${origin}/files/${film.id}`],
      ['GET', `${origin}/files/${film.id}`],
    ])
    for (const call of calls) {
      expect(call.redirect).toBe('manual')
      expect(call.headers.get('Authorization')).toBe(`Bearer ${auth}`)
      expect(call.headers.get('X-Device-Id')).toBe(null)
      expect(call.headers.get('X-Captcha-Token')).toBe(null)
      expect(call.headers.get('X-Client-Id')).toBe(null)
      expect(call.headers.get('X-Client-Version')).toBe(null)
      expect(call.headers.get('Referer')).toBe(null)
      expect(call.headers.get('Accept')).toBe('application/json')
      expect(call.headers.get('Content-Type')).toBe('application/json')
      expect(call.url.href + call.body).not.toContain(auth)
    }
    expect(Object.fromEntries(calls[0].url.searchParams)).toEqual({
      parent_id: '',
      limit: '100',
      page_token: '',
      with_audit: 'true',
      filters: JSON.stringify({ phase: { eq: finished }, trashed: { eq: false } }),
    })
    expect(calls[1].url.searchParams.get('page_token')).toBe('next/+')
    expect(calls[1].url.searchParams.get('parent_id')).toBe('A')
    expect(JSON.parse(calls[2].body)).toEqual({ parent_id: 'A', kind: 'drive#folder', name: 'Movies' })
    expect(JSON.parse(calls[3].body)).toEqual({ name: 'New.mkv' })
    expect(Object.fromEntries(calls[4].url.searchParams)).toEqual({ usage: 'ALL' })
  })

  it('[spec: cloud-drives/providers] resumes a root listing with a nonempty cursor ID and sends the empty root ID to the service', async () => {
    const { context, calls } = requests(
      credential,
      { files: [], next_page_token: 'second' },
      { files: [film] },
      { file: folder },
      { id: 'unexpected', name: 'New.mkv' },
      { id: film.id, name: 'wrong.mkv' },
    )
    const client = drive(context)
    expect(client.rootId.trim()).not.toBe('')
    const page = await client.list(client.rootId, null)
    const second = await client.list(client.rootId, page.next)
    expect(second.items).toEqual([entry])
    expect(calls[1].url.searchParams.get('page_token')).toBe('second')
    expect(calls[1].url.searchParams.get('parent_id')).toBe('')
    expect(await client.createFolder(client.rootId, folder.name)).toBe(folder.id)
    expect(JSON.parse(calls[2].body).parent_id).toBe('')
    await refused(client.rename(entry, 'New.mkv'), 'invalid')
    await refused(client.rename(entry, 'New.mkv'), 'invalid')
  })

  it('[spec: cloud-drives/providers] inspects a protected share and saves only selected files into an explicit folder', async () => {
    const caption = { ...film, id: 'caption', name: 'Film.srt', size: 21 }
    const { calls, context } = requests(
      credential,
      { ...share, files: [folder], pass_code_token: 'share-key', next_page_token: 'root-next' },
      { ...share, files: [] },
      { ...share, files: [film, { ...film, id: 'do-not-copy' }, caption] },
      { restore_status: 'RESTORE_START', restore_task_id: 'task-1', share_status: 'OK' },
      { id: 'task-1', phase: 'PHASE_TYPE_PENDING' },
      { id: 'task-1', phase: running },
      { id: 'task-1', phase: finished },
    )
    const link = await drive(context).openShare({ code: 'link', passcode: 'a+b' })
    const root = await link.list(link.rootId, null)
    expect(root.items[0]).toEqual({ id: 'A', name: 'Library', folder: true, sizeBytes: 0 })
    expect(root.next).toBe('root-next')
    expect(await link.list(link.rootId, root.next)).toEqual({ items: [], next: null })
    const { items } = await link.list(root.items[0].id, null)
    expect(items[0]).toEqual(entry)
    expect(items[2].sizeBytes).toBe(21)
    await timed(async () => link.save('A', [items[0], items[2]], 'library'), 1500)
    expect(calls.map((c) => [c.method, c.url.origin + c.url.pathname])).toEqual([
      ['GET', `${origin}/share`],
      ['GET', `${origin}/share/detail`],
      ['GET', `${origin}/share/detail`],
      ['POST', `${origin}/share/restore`],
      ['GET', `${origin}/tasks/task-1`],
      ['GET', `${origin}/tasks/task-1`],
      ['GET', `${origin}/tasks/task-1`],
    ])
    expect(Object.fromEntries(calls[0].url.searchParams)).toEqual({
      share_id: 'link',
      pass_code: 'a+b',
      limit: '100',
    })
    expect(calls[1].url.searchParams.get('page_token')).toBe('root-next')
    expect(calls[1].url.searchParams.get('parent_id')).toBe('')
    expect(Object.fromEntries(calls[2].url.searchParams)).toEqual({
      share_id: 'link',
      pass_code_token: 'share-key',
      parent_id: 'A',
      page_token: '',
      limit: '100',
    })
    expect(calls[2].url.searchParams.has('pass_code')).toBe(false)
    expect(JSON.parse(calls[3].body)).toEqual({
      share_id: 'link',
      pass_code_token: 'share-key',
      file_ids: [film.id, 'caption'],
      parent_id: 'library',
      specify_parent_id: true,
    })
    expect(calls[3].headers.get('Authorization')).toBe(`Bearer ${auth}`)
  })

  it('[spec: cloud-drives/providers] accepts confirmed public saves and prevents an empty selection from restoring everything', async () => {
    const { context, calls } = requests(credential, share, { restore_status: 'RESTORE_COMPLETE' })
    const client = drive(context)
    const link = await client.openShare({ code: 'link' })
    await refused(link.save(link.rootId, [], client.rootId), 'invalid')
    await refused(link.save(link.rootId, [entry, { ...entry, folder: true }], client.rootId), 'invalid')
    await link.save(link.rootId, [entry], client.rootId)
    expect(calls).toHaveLength(2)
    expect(JSON.parse(calls[1].body)).toMatchObject({
      pass_code_token: '',
      file_ids: [film.id],
      parent_id: '',
      specify_parent_id: true,
    })
  })

  it('[spec: cloud-drives/providers] stops polling immediately when the first restore check is complete', async () => {
    const { context, calls } = requests(
      credential,
      share,
      { restore_status: 'RESTORE_START', restore_task_id: 'saved' },
      { id: 'saved', phase: finished },
    )
    const link = await drive(context).openShare({ code: 'link' })
    await timed(async () => link.save(link.rootId, [entry], 'library'), 0)
    expect(calls.map((c) => c.url.pathname)).toEqual([
      '/drive/v1/share',
      '/drive/v1/share/restore',
      '/drive/v1/tasks/saved',
    ])
  })

  it('[spec: cloud-drives/providers] refuses expired shares, missing pass tokens, foreign pages, failed and unconfirmed tasks', async () => {
    const { context, calls } = requests(
      credential,
      { ...share, share_status: 'PASS_CODE_ERROR' },
      share,
      { ...share, share_id: 'other' },
      share,
      { ...share, share_id: 'other' },
      { ...share, error: 'share_access_denied' },
      { restore_status: 'RESTORE_UNKNOWN' },
      { restore_status: 'RESTORE_START' },
      { restore_status: 'RESTORE_START', restore_task_id: '../files' },
      { restore_status: 'RESTORE_START', restore_task_id: 'id' },
      { phase: 'PHASE_TYPE_ERROR' },
      { restore_status: 'RESTORE_START', restore_task_id: 'id' },
      { id: 'elsewhere', phase: finished },
      { restore_status: 'RESTORE_START', restore_task_id: 'id' },
      ...Array(3).fill({ phase: running }),
    )
    const client = drive(context)
    await refused(client.openShare({ code: 'link' }), 'share')
    await refused(client.openShare({ code: 'link', passcode: 'bad' }), 'share')
    await refused(client.openShare({ code: 'link' }), 'share')
    const link = await client.openShare({ code: 'link' })
    await refused(link.list('folder', null), 'share')
    await refused(link.list('folder', null), 'share')
    for (const reason of ['share', 'invalid', 'invalid', 'rejected', 'invalid'] as const)
      await refused(link.save('', [entry], 'dest'), reason)
    await timed(() => refused(link.save('', [entry], 'dest'), 'pending'), 1500)
    expect(calls.filter((c) => c.url.pathname.includes('/tasks/'))).toHaveLength(5)
  })

  it('[spec: cloud-drives/providers] distinguishes bad credentials, verification requests and provider failures from empty folders', async () => {
    for (const [answer, reason] of [
      [new Response(auth, { status: 401 }), 'authorization'],
      [new Error(auth), 'unavailable'],
      [{ files: [], error: 'captcha_invalid', error_description: auth }, 'authorization'],
      [{ files: [], error_code: 4121 }, 'authorization'],
      [{ files: [], review_url: 'https://unsafe.example/' }, 'authorization'],
      [{ files: [], captcha_url: 'https://unsafe.example/' }, 'authorization'],
      [{ files: [], error_code: 13, error_description: auth }, 'rejected'],
      [{ files: [], error_code: 'refused' }, 'rejected'],
      [{ files: [], error_code: 0, code: 16 }, 'authorization'],
      [{ files: [], code: 'PermissionDenied' }, 'rejected'],
      [{ files: [], success: false }, 'rejected'],
      [{ files: [], error: 'file_name_conflict' }, 'conflict'],
      [new Response(auth, { status: 500 }), 'unavailable'],
      [Response.redirect('https://attacker.test/'), 'rejected'],
      [Response.json({ files: [] }, { status: 206 }), 'invalid'],
      [Response.json({ files: [] }, { headers: { 'Content-Range': 'bytes 0-2/4' } }), 'invalid'],
      [new Response('not json'), 'invalid'],
      [{}, 'invalid'],
      [{ files: [{ ...film, size: undefined }] }, 'invalid'],
      [{ files: [{ ...film, size: '9007199254740999' }] }, 'invalid'],
      [new Response('{"files":[{"id":9007199254740999,"kind":"drive#file","name":"film.mkv","size":"5"}]}'), 'invalid'],
      [{ files: [], next_page_token: 'repeat' }, 'invalid'],
    ] as const) {
      const { context, calls } = requests(credential, answer)
      await refused(drive(context).list('', 'repeat'), reason)
      expect(calls).toHaveLength(1)
    }
    const { context } = requests(credential, new Response(auth, { status: 409 }), { files: [], error: 'denied' })
    const client = drive(context)
    await refused(client.createFolder('', 'Movies'), 'conflict')
    await refused(client.openShare({ code: 'link' }), 'share')
    expect(() => drive({ ...context, credential: 'broken\r\nsession' })).toThrow(new DriveError('authorization'))
  })

  it('[spec: cloud-drives/providers] will not fetch a foreign file path or return credentials, insecure URLs or lookalike hosts', async () => {
    const { context: httpCtx } = requests(credential, { web_content_link: `http://${cdn}/plain` })
    const upgraded = await pikpakDrive(httpCtx).download({ id: 'file-1', name: 'x', folder: false, sizeBytes: 1 })
    expect(upgraded.url).toBe(`https://${cdn}/plain`)

    const links = [
      'bad',
      `ftp://${cdn}/plain`,
      `https://a:secret@${cdn}/`,
      `https://${cdn}:81/file`,
      `https://${cdn}.evil.test/`,
    ]
    const { context, calls } = requests(credential, ...links.map((web_content_link) => ({ web_content_link })), {
      phase: running,
      web_content_link: `https://${cdn}/pending`,
    })
    const client = drive(context)
    await refused(client.download({ ...entry, id: '../../other' }), 'invalid')
    for (let i = 0; i <= links.length; i++) await refused(client.download(entry), 'invalid')
    expect(calls.every((call) => call.url.origin === api)).toBe(true)
    expect(calls).toHaveLength(links.length + 1)
  })

  it.each([
    { membership: { type: 'platinum', status: 'ok', expire: '2999-01-29T07:05:41+08:00' }, tier: 'vip' },
    { membership: { type: 'platinum', status: 'ok', expire: '2020-01-29T07:05:41+08:00' }, tier: 'free' },
    { membership: { type: 'novip', status: 'ok', expire: '' }, tier: 'free' },
  ])('[spec: cloud-drives/providers] reads a $membership.type account until $membership.expire as $tier', async ({
    membership,
    tier,
  }) => {
    const { context, calls } = requests(
      credential,
      { quota: { limit: '10995116277760', usage: '1763690589' }, expires_at: '' },
      { data: membership },
    )
    expect(await pikpakDrive(context).quota?.()).toEqual({
      totalBytes: 10995116277760,
      usedBytes: 1763690589,
      account: { tier },
    })
    expect(calls.map((call) => call.url.pathname)).toEqual(['/drive/v1/about', '/drive/v1/privilege/vip'])
  })

  const hash = '6b4f89a54e2d27ecd7e8da05b4ab8fd9d1d8b119'
  const input = {
    parentId: 'A',
    name: 'hello.txt',
    objectKey: 'Library/hello.txt',
    totalBytes: 5,
    partSizeBytes: 102400,
    hashes: { gcid: hash },
  }
  const saved = {
    id: 'new',
    name: input.name,
    kind: 'drive#file',
    phase: finished,
    parent_id: 'A',
    size: '5',
    hash: hash.toUpperCase(),
  }
  const endpoint = 'vip-lixian-07.upload-a10b.mypikpak.net'
  const bucket = 'vip-lixian-07'
  const host = 'vip-lixian-07.mypikpak.com'
  const params = {
    endpoint,
    bucket,
    key: 'folder/file +1',
    access_key_id: 'temporary-key',
    access_key_secret: 'temporary-secret',
    security_token: 'temporary-session',
    expiration: '2099-12-01T00:00:00Z',
  }
  const miss = {
    file: { ...saved, phase: running },
    upload_type: 'UPLOAD_TYPE_RESUMABLE',
    resumable: { provider: 'PROVIDER_ALIYUN', params },
  }
  const start = '<InitiateMultipartUploadResult><UploadId>upload-1</UploadId></InitiateMultipartUploadResult>'
  const end = '<CompleteMultipartUploadResult><ETag>&quot;result&quot;</ETag></CompleteMultipartUploadResult>'

  it('[spec: cloud-drives/instant] sends the GCID and skips every part only on confirmed matching content', async () => {
    const { context, calls } = requests(credential, { file: saved, upload_type: 'UPLOAD_TYPE_UNKNOWN' })
    const writer = upload(context)
    const hit = await writer.start(input)
    expect(hit).toEqual({ state: null, instant: true, resultEtag: hash, fileId: saved.id })
    await writer.abort!(hit.state)
    expect(calls).toHaveLength(1)
    expect(calls[0].url.href).toBe(`${origin}/files`)
    expect(calls[0].method).toBe('POST')
    expect(JSON.parse(calls[0].body)).toEqual({
      parent_id: 'A',
      name: input.name,
      kind: 'drive#file',
      upload_type: 'UPLOAD_TYPE_RESUMABLE',
      size: '5',
      hash: hash.toUpperCase(),
      id: '',
      folder_type: 'NORMAL',
      resumable: { provider: 'PROVIDER_ALIYUN' },
    })
  })

  it('[spec: cloud-drives/instant] refuses absent GCID, mismatched content, failed starts and incomplete instant claims', async () => {
    const { context, calls } = requests(credential)
    const writer = upload(context)
    await refused(writer.start({ ...input, hashes: {} }), 'invalid')
    await refused(writer.start({ ...input, hashes: { gcid: 'sha1' } }), 'invalid')
    expect(calls).toHaveLength(0)
    for (const [answer, reason] of [
      [{ error: 'storage_full', file: saved }, 'rejected'],
      [{ success: false, file: saved }, 'rejected'],
      [{ file: { ...saved, hash: 'other' } }, 'invalid'],
      [{ file: { ...saved, size: 11 } }, 'invalid'],
      [{ file: { ...saved, name: 'changed' } }, 'conflict'],
      [{ file: { ...saved, parent_id: 'foreign' } }, 'conflict'],
      [{ file: { ...saved, phase: 'PHASE_TYPE_ERROR' } }, 'rejected'],
      [{ file: { ...saved, trashed: true } }, 'invalid'],
      [{ file: miss.file }, 'invalid'],
      [{ ...miss, file: saved }, 'invalid'],
      [{ ...miss, upload_type: 'UPLOAD_TYPE_UNKNOWN' }, 'invalid'],
      [{ ...miss, resumable: undefined }, 'invalid'],
      [{}, 'invalid'],
      [{ file: saved, resumable: { provider: 'other' } }, 'invalid'],
    ] as const) {
      const request = requests(credential, answer)
      await refused(upload(request.context).start(input), reason)
      expect(request.calls.map((c) => c.url.href)).toEqual([`${origin}/files`])
    }
  })

  it('[spec: cloud-drives/uploads] accepts pending root uploads, enforces minimum part sizes and caps grants to the exact session lifetime', async () => {
    const expire = Date.parse(params.expiration)
    const clock = vi.spyOn(Date, 'now').mockReturnValue(expire - 40_000)
    try {
      const target = {
        ...miss,
        file: { ...saved, phase: 'PHASE_TYPE_PENDING', parent_id: undefined },
        resumable: {
          ...miss.resumable,
          params: { ...params, endpoint: 'https://mypikpak.net/' },
        },
      }
      const { context, calls } = requests(credential, target, new Response(start), target, new Response(start), target)
      const writer = upload(context)
      const root = { ...input, objectKey: input.name, parentId: drive(context).rootId, partSizeBytes: 1 }
      const small = await writer.start(root)
      expect(JSON.parse(calls[0].body).parent_id).toBe('')
      expect(calls[1].url.hostname).toBe(host)
      expect(small.partSizeBytes).toBe(102400)
      const larger = await writer.start({ ...root, partSizeBytes: 524288 })
      expect(larger.partSizeBytes).toBe(524288)
      const [grant] = await writer.grants!(larger.state, [1])
      expect(grant.expiresAt).toBe(expire)
      await refused(writer.grants!(larger.state, [1, 2]), 'invalid')
      await refused(writer.grants!({ ...Object(larger.state), provider: 'other' }, [1]), 'invalid')
      clock.mockReturnValue(expire)
      await refused(writer.grants!(larger.state, [1]), 'authorization')
      await refused(writer.start(root), 'authorization')
      expect(calls).toHaveLength(5)
    } finally {
      clock.mockRestore()
    }
  })

  it('[spec: cloud-drives/uploads] sends no object grant to provider lookalikes or unrecognized endpoint paths', async () => {
    for (const endpoint of [
      'oss-cn-shenzhen.aliyuncs.com.bad.test',
      'bad.oss-cn-shenzhen.aliyuncs.com',
      'oss-cn-shen/zhen.aliyuncs.com',
      'oss-cn-https://shenzhen.aliyuncs.com',
      'upload-a10b.mypikpak.net.attacker.test',
      'other.mypikpak.com',
    ]) {
      const { context, calls } = requests(credential, {
        ...miss,
        resumable: { ...miss.resumable, params: { ...params, endpoint } },
      })
      await refused(upload(context).start(input), 'invalid')
      expect(calls.map((call) => call.url.href)).toEqual([`${origin}/files`])
    }
  })

  it('[spec: cloud-drives/instant] [spec: cloud-drives/uploads] continues a miss through scoped OSS PUT grants and ordered completion', async () => {
    const totalBytes = 102405
    const remote = { ...saved, size: String(totalBytes) }
    const { context, calls } = requests(
      credential,
      {
        ...miss,
        file: { ...remote, phase: running },
        resumable: { ...miss.resumable, params: { ...params, part_size: '102400' } },
      },
      new Response(start),
      new Response(end),
      { ...remote, phase: running },
      remote,
    )
    const writer = upload(context)
    const begun = await writer.start({ ...input, totalBytes, partSizeBytes: 409600 })
    expect(begun.instant).toBeUndefined()
    expect(begun.partSizeBytes).toBe(102400)
    const persisted = JSON.parse(JSON.stringify(begun.state))
    const grants = await writer.grants!(persisted, [1, 2])
    const target = `https://${host}/folder/file%20%2B1`
    expect(grants).toHaveLength(2)
    for (const [index, grant] of grants.entries()) {
      expect(grant).toMatchObject({
        method: 'PUT',
        partNumber: index + 1,
        url: `${target}?partNumber=${index + 1}&uploadId=upload-1`,
      })
      expect(grant.headers?.Authorization).toMatch(/^OSS temporary-key:/u)
      expect(grant.headers?.['x-oss-security-token']).toBe('temporary-session')
      expect(grant.expiresAt).toBeGreaterThan(Date.now())
      expect(JSON.stringify(grant)).not.toContain('temporary-secret')
      expect(JSON.stringify(grant)).not.toContain(auth)
      expect(JSON.stringify(grant)).not.toContain('session-verification')
    }
    expect(grants[0].headers?.Authorization).not.toEqual(grants[1].headers?.Authorization)
    await refused(writer.grants!(persisted, [0]), 'invalid')
    await refused(writer.grants!(persisted, [3]), 'invalid')
    await refused(writer.complete(persisted, [{ partNumber: 1, etag: 'one' }]), 'invalid')
    expect(calls).toHaveLength(2)
    const result = await timed(
      () =>
        writer.complete(persisted, [
          { partNumber: 2, etag: 'two' },
          { partNumber: 1, etag: '"one"' },
        ]),
      500,
    )
    expect(result).toEqual({ fileId: saved.id, resultEtag: '"result"' })
    expect(calls.map((call) => [call.method, call.url.href])).toEqual([
      ['POST', `${origin}/files`],
      ['POST', `${target}?uploads`],
      ['POST', `${target}?uploadId=upload-1`],
      ['GET', `${origin}/files/new`],
      ['GET', `${origin}/files/new`],
    ])
    expect(calls[2].body).toBe(
      '<CompleteMultipartUpload><Part><PartNumber>1</PartNumber><ETag>"one"</ETag></Part><Part><PartNumber>2</PartNumber><ETag>"two"</ETag></Part></CompleteMultipartUpload>',
    )
    expect(calls[2].headers.get('Authorization')).toMatch(/^OSS temporary-key:/u)
  })

  it('[spec: cloud-drives/uploads] aborts the object upload, never deletes a drive file, and rejects expired or untrusted grants', async () => {
    const { context, calls } = requests(
      credential,
      ...[
        { ...params, endpoint: 'https://oss-cn-shenzhen.aliyuncs.com.evil.test' },
        { ...params, expiration: '2000-01-01T00:00:00Z' },
      ].map((params) => ({ ...miss, resumable: { ...miss.resumable, params } })),
      { ...miss, resumable: { ...miss.resumable, params: { ...params, expiration: undefined } } },
      new Response(start),
      new Response(null, { status: 204 }),
    )
    const writer = upload(context)
    await refused(writer.start(input), 'invalid')
    await refused(writer.start(input), 'authorization')
    const ref = await writer.start(input)
    const [grant] = await writer.grants!(ref.state, [1])
    expect(grant.url).toContain(host)
    expect(grant.expiresAt).toBeGreaterThan(Date.now())
    await refused(writer.grants!({}, [1]), 'invalid')
    await refused(writer.grants!({ ...Object(ref.state), expiresAt: 0 }, [1]), 'authorization')
    await writer.abort!(ref.state)
    expect(calls.map((c) => [c.method, c.url.hostname])).toEqual([
      ['POST', new URL(api).hostname],
      ['POST', new URL(api).hostname],
      ['POST', new URL(api).hostname],
      ['POST', host],
      ['DELETE', host],
    ])
    expect(calls[4].url.searchParams.get('uploadId')).toBe('upload-1')
  })

  it('[spec: cloud-drives/uploads] never confirms an interrupted transfer or returns a provider error body', async () => {
    const { context, calls } = requests(
      credential,
      miss,
      new Error(auth),
      miss,
      new Response(start),
      new Response(`<Error>${auth}</Error>`),
      new Response(end),
      { ...saved, id: 'wrong' },
      new Response(end),
      miss.file,
      miss.file,
      miss.file,
    )
    const writer = upload(context)
    await refused(writer.start(input), 'unavailable')
    const ref = await writer.start(input)
    const parts = [{ partNumber: 1, etag: 'one' }]
    await refused(writer.complete(ref.state, parts), 'rejected')
    await refused(writer.complete(ref.state, parts), 'invalid')
    await timed(() => refused(writer.complete(ref.state, parts), 'pending'), 1500)
    expect(calls.slice(-3).map((call) => call.url.pathname)).toEqual(Array(3).fill('/drive/v1/files/new'))
  })

  it('[spec: cloud-drives/unanswered-save-not-repeated] treats a failed PikPak task poll as an unconfirmed save but a failed task as a refusal', async () => {
    const pollError = requests(
      credential,
      share,
      { restore_status: 'RESTORE_START', restore_task_id: 'task-1', share_status: 'OK' },
      new Response('{}', { status: 401 }),
    )
    const linkError = await drive(pollError.context).openShare({ code: 'link' })
    const failedPoll = await linkError.save('A', [entry], 'library').catch((error: unknown) => error)
    expect(failedPoll).toBeInstanceOf(SaveUnconfirmedError)
    expect(failedPoll).toMatchObject({ reason: 'authorization' })

    const taskFailed = requests(
      credential,
      share,
      { restore_status: 'RESTORE_START', restore_task_id: 'task-1', share_status: 'OK' },
      { id: 'task-1', phase: 'PHASE_TYPE_ERROR' },
    )
    const linkFailed = await drive(taskFailed.context).openShare({ code: 'link' })
    const failedTask = await linkFailed.save('A', [entry], 'library').catch((error: unknown) => error)
    expect(failedTask).toBeInstanceOf(DriveError)
    expect(failedTask).not.toBeInstanceOf(SaveUnconfirmedError)
    expect(failedTask).toMatchObject({ reason: 'rejected' })
  })
})
