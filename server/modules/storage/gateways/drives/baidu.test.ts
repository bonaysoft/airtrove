import { openCredential, upstream } from '@server/test-support/drive-request-upstream'
import { describe, expect, it } from 'vitest'
import { baiduDrive } from './baidu'

const token = 'private-access-token'
const id = '9360528004292036111'
const name = '电影 1.mkv'
const path = `/Movies/${name}`
const item = { fs_id: id, server_filename: name, path, isdir: 0, size: 7, server_mtime: 101 }
const folder = { fs_id: '3', server_filename: 'Movies', path: '/Movies', isdir: 1 }
const file = { id, name, sizeBytes: 7, folder: false, revision: '101', extra: { path } }
const form = (body: string) => Object.fromEntries(new URLSearchParams(body))
const dlink = 'https://d.pcs.baidu.com/rest/2.0/pcs/file?method=download&sign=signed'
const cdn = 'https://c2.baidupcs.com/file?sign=file-only'
const metadata = (url = dlink, fs_id = id) => ({ errno: 0, list: [{ fs_id, dlink: url }] })
const redirect = (location: string) => new Response(null, { status: 302, headers: { location } })

describe('Baidu Netdisk', () => {
  it('[spec: cloud-drives/providers] uses just the Open token for folders, exact file ids, management and scoped playback', async () => {
    const { context, calls } = upstream(
      token,
      { errno: 0, list: [folder], has_more: '1' },
      { errno: 0, list: [], has_more: 0 },
      new Response(
        `{"errno":0,"list":[{"fs_id":${id},"server_filename":"${name}","isdir":"0","path":"${path}","size":"7","md5":"${'a'.repeat(32)}","server_mtime":101}]}`,
      ),
      { errno: 0, fs_id: '7', path: '/Movies/New', isdir: 1 },
      { errno: 0, info: [{ errno: 0, path }] },
      metadata(),
      redirect(cdn),
    )
    const client = baiduDrive(context)
    expect(client.rootId).toBe('/')
    const first = await client.list('/', null)
    expect(first).toEqual({
      items: [{ id: '/Movies', name: 'Movies', sizeBytes: 0, folder: true, extra: { path: '/Movies' } }],
      next: '1',
    })
    expect(await client.list('/', first.next)).toEqual({ items: [], next: null })
    const { items } = await client.list(first.items[0].id, null)
    expect(items).toEqual([{ ...file, revision: 'a'.repeat(32) }])
    expect(await client.createFolder('/Movies', 'New')).toBe('/Movies/New')
    await client.rename(items[0], 'renamed.mkv')
    const playback = await client.download(file)
    expect(playback).toEqual({ url: cdn, headers: { 'User-Agent': 'pan.baidu.com' }, getOnly: true })
    expect(JSON.stringify(playback)).not.toContain('private')
    for (const { url, redirect, headers } of calls.slice(0, 6)) {
      expect(url.origin).toBe('https://pan.baidu.com')
      expect(url.searchParams.get('access_token')).toBe(token)
      expect(redirect).toBe('manual')
      expect(headers.has('cookie')).toBe(false)
      expect(headers.get('accept')).toBe('application/json')
      expect(headers.get('user-agent')).toBe('pan.baidu.com')
    }
    expect(calls.map((c) => c.url.searchParams.get('method'))).toEqual([
      'list',
      'list',
      'list',
      'create',
      'filemanager',
      'filemetas',
      'download',
    ])
    expect(calls.map((c) => c.method)).toEqual(['GET', 'GET', 'GET', 'POST', 'POST', 'GET', 'HEAD'])
    expect(Object.fromEntries(calls[1].url.searchParams)).toMatchObject({
      start: '1',
      dir: '/',
      limit: '100',
      order: 'name',
      desc: '0',
    })
    expect(calls[2].url.searchParams.get('dir')).toBe('/Movies')
    expect(form(calls[3].body)).toEqual({ path: '/Movies/New', size: '0', isdir: '1', rtype: '0' })
    expect(calls[4].url.searchParams.get('opera')).toBe('rename')
    expect(form(calls[4].body)).toEqual({
      async: '0',
      filelist: JSON.stringify([{ path, newname: 'renamed.mkv' }]),
      ondup: 'fail',
    })
    expect(calls[5].url.pathname).toBe('/rest/2.0/xpan/multimedia')
    expect(Object.fromEntries(calls[5].url.searchParams)).toMatchObject({ fsids: `[${id}]`, dlink: '1' })
    expect(calls[6]).toMatchObject({ method: 'HEAD', redirect: 'manual' })
    expect(calls[6].url.href).toBe(`${dlink}&access_token=${token}`)
  })

  it('[spec: cloud-drives/providers] does not expose Baidu md5 as a verified digest', async () => {
    const encrypted = '239f77dfane378d8a8809b7c255f3110'
    const { context } = upstream(token, { errno: 0, list: [{ ...item, md5: encrypted }] })
    const { items } = await baiduDrive(context).list('/Movies', null)
    expect(items[0]).toMatchObject({ revision: encrypted })
    expect(items[0].digest).toBeUndefined()
  })

  it('[spec: cloud-drives/providers] uses explicit pagination flags, totals and then full pages to determine whether to continue', async () => {
    const full = Array.from({ length: 100 }, (_, i) => ({
      ...folder,
      fs_id: i + 1,
      server_filename: `dir${i}`,
      path: `/dir${i}`,
    }))
    const { context } = upstream(
      token,
      { errno: 0, list: [folder], cur_total: 2 },
      { errno: 0, list: [folder], cur_total: 2 },
      { errno: 0, list: full },
      { errno: 0, list: full, has_more: 0, cur_total: 200 },
      { errno: 0, list: [] },
    )
    const client = baiduDrive(context)
    expect((await client.list('/', null)).next).toBe('1')
    expect((await client.list('/', '1')).next).toBeNull()
    expect((await client.list('/', null)).next).toBe('100')
    expect((await client.list('/', null)).next).toBeNull()
    expect(await client.list('/', null)).toEqual({ items: [], next: null })
  })

  it('[spec: cloud-drives/providers] resolves only approved PCS and Pan download endpoints with the Open token', async () => {
    const target = 'https://cdn.pcs.baidu.com/file?sign=scoped'
    const { context, calls } = upstream(
      openCredential,
      metadata('https://pcs.baidu.com/file'),
      redirect(target),
      metadata('https://pan.baidu.com/file'),
      redirect(target),
    )
    const client = baiduDrive(context)
    for (const host of ['pcs.baidu.com', 'pan.baidu.com']) {
      await expect(client.download(file)).resolves.toMatchObject({ url: target })
      expect(calls.at(-1)?.url.href).toBe(`https://${host}/file?access_token=${token}`)
      expect(calls.at(-1)?.headers.has('cookie')).toBe(false)
    }
  })

  it.each([
    'https://c2.baidupcs.com/file/%70rivate-access-token',
    'https://c2.baidupcs.com/file?%70rivate-access-token=1',
    'https://c2.baidupcs.com/file/%zz',
  ])('[spec: cloud-drives/providers] rejects a malformed or credential-bearing playback URL %s', async (location) => {
    const { context, calls } = upstream(openCredential, metadata(), redirect(location))
    await expect(baiduDrive(context).download(file)).rejects.toMatchObject({ name: 'DriveError', reason: 'invalid' })
    expect(calls).toHaveLength(2)
  })

  it('[spec: cloud-drives/providers] does not return the raw token even when a percent escape overlaps it', async () => {
    const { context } = upstream('61ccess-token', metadata(), redirect(`${cdn}&key=%61ccess-token`))
    await expect(baiduDrive(context).download(file)).rejects.toMatchObject({ reason: 'invalid' })
  })

  it('[spec: cloud-drives/providers] never follows a foreign link with credentials or returns a token-bearing redirect', async () => {
    const { context, calls } = upstream(
      openCredential,
      metadata(dlink, '42'),
      metadata('https://pcs.baidu.com.example/file'),
      metadata('http://d.pcs.baidu.com/file'),
      metadata('https://evil.test@d.pcs.baidu.com/file'),
      metadata('https://other.pcs.baidu.com/file'),
      metadata(),
      redirect('https://baidupcs.com.example/x'),
      metadata(),
      redirect(`${cdn}&access_token=other`),
      metadata(),
      redirect(`${cdn}&key=${token}`),
      metadata(),
      redirect(`${cdn}&key=%70rivate-access-token`),
      metadata(),
      new Response(null),
      metadata(),
      new Response(null, { status: 302 }),
    )
    const client = baiduDrive(context)
    for (const reason of [
      'invalid',
      'invalid',
      'invalid',
      'invalid',
      'invalid',
      'invalid',
      'invalid',
      'invalid',
      'invalid',
      'rejected',
      'invalid',
    ]) {
      await expect(client.download(file)).rejects.toMatchObject({ name: 'DriveError', reason })
    }
    expect(calls.filter((c) => c.method === 'HEAD')).toHaveLength(6)
    expect(calls.every((c) => ['https://pan.baidu.com', 'https://d.pcs.baidu.com'].includes(c.url.origin))).toBe(true)
  })

  it('[spec: cloud-drives/providers] rejects unsafe names, wrong parents, login errors, challenges and malformed pages', async () => {
    const unreadable = new Response(
      new ReadableStream({
        start(c) {
          c.error(new Error(token))
        },
      }),
    )
    const { context, calls } = upstream(
      token,
      { errno: 0, list: [item] },
      { errno: 0, has_more: 1, list: [] },
      { errno: 0 },
      { list: [] },
      { errno: -6, list: [] },
      { errno: 0, error_code: 111, list: [] },
      { errno: 0, need_vcode: 1, list: [] },
      { errno: 0, error: token, list: [] },
      { errno: 0, error_no: -8, list: [] },
      { errno: -30, list: [] },
      new Response(token, { status: 409 }),
      new Response(token, { status: 500 }),
      new Response(token, { status: 400 }),
      unreadable,
      { errno: 0, info: [{ errno: -8 }] },
      { errno: 0, info: [{ errno: -7 }] },
    )
    const client = baiduDrive(context)
    await expect(client.createFolder('/Movies', '../new')).rejects.toMatchObject({ reason: 'invalid' })
    await expect(client.list('/../private', null)).rejects.toMatchObject({ reason: 'invalid' })
    await expect(client.createFolder('/', '.')).rejects.toMatchObject({ reason: 'invalid' })
    await expect(client.list('Movies', null)).rejects.toMatchObject({ reason: 'invalid' })
    expect(calls).toHaveLength(0)
    for (const reason of [
      'invalid',
      'invalid',
      'invalid',
      'invalid',
      'authorization',
      'authorization',
      'rejected',
      'rejected',
      'conflict',
      'conflict',
      'conflict',
      'unavailable',
      'rejected',
      'unavailable',
    ]) {
      const error = await client.list('/', null).catch((e) => e)
      expect(error).toMatchObject({ name: 'DriveError', reason })
      expect(String(error)).not.toContain(token)
      expect(error.cause).toBeUndefined()
    }
    for (const reason of ['conflict', 'rejected'])
      await expect(client.rename(file, 'new.mkv')).rejects.toMatchObject({ reason })
  })

  it('[spec: cloud-drives/providers] reads quota and account identity with the Open API token', async () => {
    const { context, calls } = upstream(
      token,
      { errno: 0, total: 1000, used: 250 },
      { errno: 0, netdisk_name: '  nova  ', baidu_name: 'ignored', vip_type: 2 },
    )
    await expect(baiduDrive(context).quota!()).resolves.toEqual({
      totalBytes: 1000,
      usedBytes: 250,
      account: { name: 'nova', tier: 'svip' },
    })
    expect(calls[0]).toMatchObject({ method: 'GET', redirect: 'manual' })
    expect(calls[0].url.pathname).toBe('/api/quota')
    expect(Object.fromEntries(calls[0].url.searchParams)).toEqual({
      access_token: token,
      checkfree: '1',
      checkexpire: '1',
    })
    expect(calls[1]).toMatchObject({ method: 'GET', redirect: 'manual' })
    expect(calls[1].url.pathname).toBe('/rest/2.0/xpan/nas')
    expect(Object.fromEntries(calls[1].url.searchParams)).toEqual({ method: 'uinfo', access_token: token })
  })

  it.each([
    [
      { baidu_name: 'legacy', vip_type: 1 },
      { name: 'legacy', tier: 'vip' },
    ],
    [
      { netdisk_name: '', baidu_name: 'fallback', vip_type: 0 },
      { name: 'fallback', tier: 'free' },
    ],
    [{ netdisk_name: '  ', baidu_name: ' ', vip_type: 3 }, undefined],
    [{}, undefined],
  ])('[spec: cloud-drives/providers] derives quota account fields from the uinfo reply %#', async (uinfo, account) => {
    const { context } = upstream(token, { errno: 0, total: 100, used: 10 }, { errno: 0, ...uinfo })
    await expect(baiduDrive(context).quota!()).resolves.toEqual({
      totalBytes: 100,
      usedBytes: 10,
      ...(account ? { account } : {}),
    })
  })

  it('[spec: cloud-drives/providers] returns no quota when Baidu reports no capacity', async () => {
    const { context, calls } = upstream(token, { errno: 0, total: 0, used: 0 })
    await expect(baiduDrive(context).quota!()).resolves.toBeNull()
    expect(calls).toHaveLength(1)
  })

  it.each([
    new Error('offline'),
    { errno: -6 },
  ])('[spec: cloud-drives/providers] keeps the quota when account details cannot be read %#', async (failure) => {
    const { context } = upstream(token, { errno: 0, total: 500, used: 100 }, failure)
    await expect(baiduDrive(context).quota!()).resolves.toEqual({ totalBytes: 500, usedBytes: 100 })
  })

  it('[spec: cloud-drives/providers] uses the CookieCloud share session to verify passcode and transfer selected Baidu files', async () => {
    const html = new Response(
      '<script>{"shareid":"555","share_uk":"99999","bdstoken":"local-token","loginstate":1}</script>',
    )
    const { context, calls } = upstream(
      token,
      { errno: 0, randsk: 'sk%2Bvalue' },
      html,
      { errno: 0, list: [{ fs_id: '5', path: '/Film.mkv', server_filename: 'Film.mkv', isdir: 0, size: 41 }] },
      { errno: 0, info: [{ errno: 0 }] },
    )
    const drive = baiduDrive({ ...context, shareCredential: 'BDUSS=auth; STOKEN=st' })
    const share = await drive.openShare({ code: '1abcd-5', passcode: '1234' })
    const page = await share.list('/', null)
    expect(page.items).toHaveLength(1)
    await share.save('/', page.items, '/Dest')
    expect(calls[0].url.pathname).toBe('/share/verify')
    expect(calls[3].url.pathname).toBe('/share/transfer')
    expect(calls[3].headers.get('cookie')).toBe('BDUSS=auth; STOKEN=st; BDCLND=sk%2Bvalue')
    await expect(baiduDrive(context).openShare({ code: '1abcd-5', passcode: '1234' })).rejects.toMatchObject({
      reason: 'authorization',
    })
    await expect(drive.openShare({ code: 'bad' })).rejects.toMatchObject({ reason: 'share' })
  })
})
