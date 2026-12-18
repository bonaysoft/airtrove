import { describe, expect, it, vi } from 'vitest'
import type { CopyProgress, StorageConfig } from '../../ports'
import type { DriveClient, DriveEntry, DriveShare } from './client'
import { parseShareLink } from './link'
import { openDriveShare } from './share'

describe('provider-bound shares [spec: cloud-drives/copy]', () => {
  it.each([
    ['quark', 'pan.quark.cn/s/abc?pwd=1234'],
    ['115', '115.com/s/abc#1234'],
    ['115', '115cdn.com/s/abc?password=1234'],
    ['115', 'anxia.com/s/abc?receive_code=1234'],
    ['aliyundrive', 'www.alipan.com/s/abc?pwd=1234'],
    ['aliyundrive', 'www.aliyundrive.com/s/abc?pwd=1234'],
    ['baidu', 'pan.baidu.com/s/abc?pwd=1234'],
    ['123pan', 'www.123pan.com/s/abc?pwd=1234'],
    ['123pan', '123865.com/s/abc?pwd=1234'],
    ['tianyi', 'cloud.189.cn/t/abc（访问码：1234）'],
    ['tianyi', 'cloud.189.cn/#/t/abc(访问码:1234)'],
    ['tianyi', 'cloud.189.cn/web/share?code=abc&accessCode=1234'],
    ['mobile', 'yun.139.com/shareweb/#/w/i/abc?pwd=1234'],
    ['mobile', 'caiyun.139.com/w/i/abc?pwd=1234'],
    ['mobile', 'caiyun.139.com/m/i?abc&pwd=1234'],
    ['mobile', 'caiyun.feixin.10086.cn/abc?pwd=1234'],
    ['uc', 'drive.uc.cn/s/abc?pass_code=1234'],
    ['pikpak', 'mypikpak.com/s/abc/subFolder?pwd=1234'],
    ['guangya', 'guangyapan.com/s/abc?shareCode=1234'],
    ['xunlei', 'pan.xunlei.com/s/abc?提取码：1234'],
  ])('recognizes %s while retaining only the share identifier and code', (kind, path) => {
    expect(parseShareLink(`https://${path}`)).toEqual({ kind, code: 'abc', passcode: '1234' })
  })
  it('rejects unknown domains, credentials, invalid paths and malformed secrets', () => {
    for (const raw of [
      '',
      'ftp://115.com/s/abc',
      'https://bad:pw@115.com/s/abc',
      'https://115.com:3000/s/abc',
      'https://115.com.test/s/abc',
      'https://115.com/a/../s/abc',
      'https://115.com/s/ab',
      'https://115.com/s/abc/more',
      'https://cloud.189.cn/t/%xx',
      'https://caiyun.139.com/m/i?url=bad',
      'https://115.com/s/a\\bc',
    ])
      expect(parseShareLink(raw)).toBeNull()
    expect(parseShareLink('https://115.com/s/abc', '<unsafe>')).toBeNull()
    expect(parseShareLink('https://115.com/s/abc?apikey=other')).toEqual({ kind: '115', code: 'abc' })
    expect(parseShareLink('https://115.com/s/abc?pwd=111', ' 2222 ')).toEqual({
      kind: '115',
      code: 'abc',
      passcode: '2222',
    })
  })
})

const config = { kind: 'quark', bucket: 'drive', credentials: { driveSession: 'cookie' } } as StorageConfig
const input = { url: 'https://pan.quark.cn/s/test?pwd=1234' }
const video = {
  id: 'shared',
  name: 'Film.mkv',
  folder: false,
  sizeBytes: 99,
  revision: 'v1',
  extra: { shareToken: 'private' },
}
const folder = { id: 'folder', name: 'Collection', folder: true, sizeBytes: 0 }
const copy = { ...video, id: 'copy' }
const key = 'Renamed.mkv'
function setup() {
  const disk: DriveEntry[] = []
  const save = vi.fn(async () => {
    disk.push({ ...copy })
  })
  const rename = vi.fn(async (item: DriveEntry, name: string) => {
    item.name = name
  })
  const share: DriveShare = {
    rootId: 'source',
    list: async (id) => ({
      items: id === 'source' ? [folder] : [video, { ...video, id: 'other', name: 'Unrelated.mkv' }],
      next: null,
    }),
    save,
  }
  const api: DriveClient = {
    rootId: 'target',
    list: async () => ({ items: disk, next: null }),
    createFolder: vi.fn(),
    rename,
    download: vi.fn(),
    openShare: vi.fn(async () => share),
  }
  const open = openDriveShare(() => api)
  return { api, share, open, disk, save, rename }
}

it('[spec: cloud-drives/copy] verifies the remote id before renaming and never saves the file twice', async () => {
  const { api, open, save, rename, disk } = setup()
  const session = await open(config, input)
  expect(api.openShare).toHaveBeenCalledWith({ code: 'test', passcode: '1234' })
  const file = session.files[0]
  expect(file).toEqual({ path: 'Collection/Film.mkv', id: video.id, revision: 'v1', sizeBytes: 99 })
  const checkpoints: CopyProgress[] = []
  const remember = async (progress: CopyProgress) => {
    checkpoints.push(progress)
  }
  await session.copy(file, key, undefined, remember)
  expect(save).toHaveBeenCalledWith('folder', [video], 'target')
  expect(checkpoints).toEqual([{ phase: 'saving' }, { phase: 'saved', id: 'copy' }, { phase: 'verified', id: 'copy' }])
  expect(disk[0]).toEqual({ ...copy, name: key })
  await session.copy(file, key, checkpoints.at(-1), remember)
  expect(save).toHaveBeenCalledTimes(1)
  expect(rename).toHaveBeenCalledTimes(1)
  disk[0].id = 'replaced'
  await expect(session.copy(file, key, checkpoints.at(-1), remember)).rejects.toMatchObject({ reason: 'conflict' })
})
it('reconciles both a lost save reply and a lost rename reply without overwriting another file', async () => {
  const { open, disk, save, rename } = setup()
  const session = await open(config, input)
  const file = session.files[0]
  const remember = vi.fn(async () => {})
  await expect(session.copy(file, key, { phase: 'saving' }, remember)).rejects.toMatchObject({ reason: 'pending' })
  disk.push({ ...copy })
  await expect(session.copy(file, key, undefined, remember)).rejects.toMatchObject({ reason: 'conflict' })
  await expect(session.copy(file, key, { phase: 'saved', id: 'wrong' }, remember)).rejects.toMatchObject({
    reason: 'conflict',
  })
  await session.copy(file, key, { phase: 'saving' }, remember)
  await session.copy(file, key, { phase: 'saved', id: copy.id }, remember)
  expect(save).not.toHaveBeenCalled()
  expect(rename).toHaveBeenCalledOnce()
  expect(remember).toHaveBeenLastCalledWith({ phase: 'verified', id: copy.id })
  disk[0] = { ...copy, sizeBytes: 1 }
  await expect(session.copy(file, key, { phase: 'saving' }, remember)).rejects.toMatchObject({ reason: 'conflict' })
})
it('refuses mismatched providers, duplicate paths, loops, substitutions and unsafe filenames', async () => {
  const { api, share, open, save } = setup()
  await expect(open(config, { url: 'https://115.com/s/abc' })).rejects.toMatchObject({ reason: 'share' })
  expect(api.openShare).not.toHaveBeenCalled()
  const session = await open(config, input)
  for (const patch of [{ id: 'other' }, { revision: 'v2' }, { path: 'missing' }, { sizeBytes: 999 }]) {
    await expect(session.copy({ ...session.files[0], ...patch }, key, undefined, vi.fn())).rejects.toMatchObject({
      reason: 'share',
    })
  }
  expect(save).not.toHaveBeenCalled()
  for (const items of [[video, video], [{ ...video, name: '../x.mkv' }], [folder]]) {
    share.list = async () => ({ items, next: null })
    await expect(open(config, input)).rejects.toMatchObject({ reason: 'invalid' })
  }
})
