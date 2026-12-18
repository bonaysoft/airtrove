import { describe, expect, it } from 'vitest'
import { baiduDrive } from './baidu'
import { combined, upstream } from './quark-uc-115-baidu.fixture'

const token = 'private-access-token'
const id = '9360528004292036111'
const name = '电影 1.mkv'
const path = `/Movies/${name}`
const item = { fs_id: id, server_filename: name, path, isdir: 0, size: 7, server_mtime: 101 }
const folder = { fs_id: '3', server_filename: 'Movies', path: '/Movies', isdir: 1 }
const file = { id, name, sizeBytes: 7, folder: false, revision: '101', extra: { path } }
const shareInfo = { code: '1abcd-5', passcode: '1234' }
const page = (loginstate = 1) =>
  new Response(
    `<script>locals.mset({"shareid":${id},"share_uk":"99999","bdstoken":"local-token","loginstate":${loginstate}});</script>`,
  )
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
        `{"errno":0,"list":[{"fs_id":${id},"server_filename":"${name}","isdir":"0","path":"${path}","size":"7","server_mtime":101}]}`,
      ),
      { errno: 0, fs_id: '7', path: '/Movies/New', isdir: 1 },
      { errno: 0, info: [{ errno: 0, path }] },
      metadata(),
      redirect(cdn),
    )
    const client = baiduDrive(context)
    expect(client.rootId).toBe('/')
    await expect(client.openShare(shareInfo)).rejects.toMatchObject({ reason: 'authorization' })
    const first = await client.list('/', null)
    expect(first).toEqual({
      items: [{ id: '/Movies', name: 'Movies', sizeBytes: 0, folder: true, extra: { path: '/Movies' } }],
      next: '1',
    })
    expect(await client.list('/', first.next)).toEqual({ items: [], next: null })
    const { items } = await client.list(first.items[0].id, null)
    expect(items).toEqual([file])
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
    expect(Object.fromEntries(calls[1].url.searchParams)).toMatchObject({ start: '1', dir: '/', limit: '100' })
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

  it('[spec: cloud-drives/providers] never follows a foreign link with credentials or returns a token-bearing redirect', async () => {
    const { context, calls } = upstream(
      combined,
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
      JSON.stringify({ accessToken: token }),
      { errno: 0, list: [item] },
      { errno: 0, has_more: 1, list: [] },
      { errno: 0 },
      { list: [] },
      { errno: -6, list: [] },
      { errno: 0, error_code: 111, list: [] },
      { errno: 0, need_vcode: 1, list: [] },
      { errno: 0, error: token, list: [] },
      { errno: 0, error_no: -8, list: [] },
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

  it('[spec: cloud-drives/providers] verifies the passcode, replaces stale share cookies and saves only the chosen ids to the specified directory', async () => {
    const { context, calls } = upstream(
      combined.replace('private-session', 'private-session; BDCLND=old'),
      { errno: 0, randsk: 'sk%2Bvalue' },
      page(),
      { errno: 0, list: [folder], cur_total: 1 },
      { errno: 0, list: [item, { ...item, fs_id: '4' }, { ...item, fs_id: '5' }], has_more: 1 },
      { errno: 0, list: [{ ...item, fs_id: '8' }] },
      { errno: 0, info: [{ errno: 0 }, { errno: 0 }] },
    )
    const tree = await baiduDrive(context).openShare(shareInfo)
    const dir = (await tree.list(tree.rootId, null)).items[0]
    expect(dir).toMatchObject({ id: '/Movies', folder: true })
    const files = await tree.list(dir.id, null)
    expect(files.next).toBe('2')
    expect((await tree.list(dir.id, files.next)).next).toBeNull()
    await expect(tree.save('/', files.items, '/Dest')).rejects.toMatchObject({ reason: 'share' })
    await expect(tree.save(dir.id, [{ ...files.items[0], id: '0' }], '/Dest')).rejects.toMatchObject({
      reason: 'share',
    })
    await tree.save(dir.id, [files.items[0], files.items[2]], '/Dest')
    expect(calls.map((c) => c.url.pathname)).toEqual([
      '/share/verify',
      '/s/1abcd-5',
      '/share/list',
      '/share/list',
      '/share/list',
      '/share/transfer',
    ])
    expect(calls[0].url.searchParams.get('surl')).toBe('abcd-5')
    expect(form(calls[0].body)).toEqual({ pwd: '1234', vcode: '', vcode_str: '' })
    expect(calls[0].headers.get('cookie')).toBe('SID=private-session')
    for (const { url, headers, redirect } of calls.slice(1)) {
      expect(url.origin).toBe('https://pan.baidu.com')
      expect(url.searchParams.has('access_token')).toBe(false)
      expect(headers.get('cookie')).toBe('SID=private-session; BDCLND=sk%2Bvalue')
      expect(redirect).toBe('manual')
    }
    expect(calls[2].url.searchParams.get('root')).toBe('1')
    expect(Object.fromEntries(calls[4].url.searchParams)).toMatchObject({
      dir: '/Movies',
      uk: '99999',
      page: '2',
      shareid: id,
      bdstoken: 'local-token',
      sekey: 'sk%2Bvalue',
    })
    expect(Object.fromEntries(calls[5].url.searchParams)).toMatchObject({
      from: '99999',
      shareid: id,
      bdstoken: 'local-token',
      ondup: 'fail',
      async: '0',
    })
    expect(form(calls[5].body)).toEqual({ fsidlist: `[${id},5]`, path: '/Dest' })
  })

  it('[spec: cloud-drives/providers] rejects an ambiguous share page without performing any transfer', async () => {
    const { context, calls } = upstream(
      combined,
      new Response(`${await page().text()}<script>{"shareid":120}</script>`),
    )
    await expect(baiduDrive(context).openShare({ code: shareInfo.code })).rejects.toMatchObject({ reason: 'share' })
    expect(calls).toHaveLength(1)
  })

  it('[spec: cloud-drives/providers] refuses invalid or locked shares, signed-out pages and per-file transfer errors', async () => {
    const { context, calls } = upstream(
      combined,
      { errno: -9, randsk: token },
      { errno: 0, randsk: 'x; SID=wrong' },
      new Response(token),
      page(0),
      page(),
      { errno: 0, list: [] },
      { errno: 0, list: [item] },
      { errno: 0, info: [{ errno: -8 }] },
      { errno: -8 },
    )
    const drive = baiduDrive(context)
    await expect(drive.openShare({ code: '../bad' })).rejects.toMatchObject({ reason: 'share' })
    for (const reason of ['share', 'share']) await expect(drive.openShare(shareInfo)).rejects.toMatchObject({ reason })
    const publicShare = { code: shareInfo.code }
    for (const reason of ['share', 'authorization'])
      await expect(drive.openShare(publicShare)).rejects.toMatchObject({ reason })
    const tree = await drive.openShare(publicShare)
    await expect(tree.list('/', '0')).rejects.toMatchObject({ reason: 'invalid' })
    await expect(tree.list('/', null)).rejects.toMatchObject({ reason: 'share' })
    const { items } = await tree.list('/', null)
    for (const reason of ['share', 'conflict'])
      await expect(tree.save('/', items, '/')).rejects.toMatchObject({ reason })
    expect(calls[5].url.searchParams.has('sekey')).toBe(false)
  })
})
