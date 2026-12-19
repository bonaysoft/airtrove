import { describe, expect, it, vi } from 'vitest'
import type { CopyProgress, StorageConfig } from '../../ports'
import type { DriveClient, DriveEntry, DriveShare } from './client'
import { listShareFiles, openDriveShare, readShareFile, transferShare } from './share'

const config = { kind: 'quark', bucket: 'drive', credentials: { driveSession: 'cookie' } } as StorageConfig
const input = { url: 'https://pan.quark.cn/s/test?pwd=1234' }
const video = {
  id: 'shared',
  name: 'Film.mkv',
  folder: false,
  sizeBytes: 99,
  revision: 'v1',
  digest: { algorithm: 'md5' as const, value: 'a'.repeat(32) },
  extra: { shareToken: 'private' },
}
const folder = { id: 'folder', name: 'Collection', folder: true, sizeBytes: 0 }
const copy = { ...video, id: 'copy' }
const key = 'Renamed.mkv'
function setup() {
  const disk: DriveEntry[] = []
  const save = vi.fn<DriveShare['save']>(async () => {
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
    download: vi.fn(),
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
  expect(file).toEqual({
    path: 'Collection/Film.mkv',
    id: video.id,
    revision: 'v1',
    sizeBytes: 99,
    digest: video.digest,
  })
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

describe('share snapshots [spec: cloud-drives/copy]', () => {
  it.each([
    { id: 'other' },
    { sizeBytes: 1 },
    { revision: 'v2' },
    { path: 'missing' },
  ])('rejects edits to the listed file itself before touching the destination (%j)', async (edit) => {
    const { api, open, save } = setup()
    api.list = vi.fn(api.list)
    const { files, copy } = await open(config, input)
    const original = { ...files[0] }
    Object.assign(files[0], edit)
    const checkpoint = vi.fn()
    await expect(copy(files[0], key, undefined, checkpoint)).rejects.toMatchObject({ reason: 'share' })
    expect(checkpoint).not.toHaveBeenCalled()
    expect(api.list).not.toHaveBeenCalled()
    expect(save).not.toHaveBeenCalled()
    await copy(original, video.name, undefined, checkpoint)
    expect(save).toHaveBeenCalledWith(folder.id, [video], 'target')
  })

  it('checks the size against the private snapshot even during a save', async () => {
    const { open, save, rename, disk } = setup()
    const session = await open(config, input)
    const file = session.files[0]
    save.mockImplementationOnce(async () => {
      file.sizeBytes = 1
      disk.push({ ...copy, sizeBytes: 1 })
    })
    const checkpoint = vi.fn()
    await expect(session.copy(file, key, undefined, checkpoint)).rejects.toMatchObject({ reason: 'conflict' })
    expect(checkpoint.mock.calls).toEqual([[{ phase: 'saving' }]])
    expect(rename).not.toHaveBeenCalled()
  })

  it('refuses duplicate names among files and folders in either order', async () => {
    const { share, open } = setup()
    const alias = { ...folder, name: video.name }
    for (const items of [
      [alias, video],
      [video, alias],
      [folder, { ...folder, id: 'other' }],
      [video, { ...video, id: 'other' }],
    ]) {
      share.list = async (id) => ({ items: id === share.rootId ? items : [], next: null })
      await expect(open(config, input)).rejects.toMatchObject({ reason: 'invalid' })
    }
  })

  it('refuses a source id that is also listed under another parent', async () => {
    const { share, open } = setup()
    share.list = async (id) => ({
      items: id === share.rootId ? [video, folder] : [{ ...video, name: 'Alias.mkv' }],
      next: null,
    })
    await expect(open(config, input)).rejects.toMatchObject({ reason: 'invalid' })
  })
})

it('creates a missing destination once and never confirms a retry against a moved folder', async () => {
  const { api, open, disk, save } = setup()
  const session = await open(config, input)
  const file = session.files[0]
  const target = 'Collection/Film.mkv'
  const parents: DriveEntry[] = []
  api.list = async (id) => ({ items: id === api.rootId ? parents : disk, next: null })
  api.createFolder = vi.fn(async () => {
    parents.push(folder)
    return folder.id
  })
  const checkpoint = vi.fn()
  await session.copy(file, target, undefined, checkpoint)
  expect(api.createFolder).toHaveBeenCalledWith(api.rootId, folder.name)
  expect(save).toHaveBeenCalledWith(folder.id, [video], folder.id)
  parents[0] = { ...folder, name: 'Moved' }
  await expect(session.copy(file, target, { phase: 'verified', id: copy.id }, checkpoint)).rejects.toMatchObject({
    reason: 'pending',
  })
  expect(api.createFolder).toHaveBeenCalledOnce()
  expect(save).toHaveBeenCalledOnce()
})

describe('bounded share traversal', () => {
  it('never follows a folder back to the share root', async () => {
    const { share, open } = setup()
    share.list = vi.fn(async () => ({ items: [{ ...folder, id: share.rootId }], next: null }))
    await expect(open(config, input)).rejects.toMatchObject({ reason: 'invalid' })
    expect(share.list).toHaveBeenCalledOnce()
  })

  it('allows sixteen nested folders but does not descend into a seventeenth', async () => {
    const { share, open } = setup()
    let depth = 16
    share.list = async (id) => {
      const level = id === share.rootId ? 0 : Number(id)
      return { items: level === depth ? [video] : [{ ...folder, id: String(level + 1) }], next: null }
    }
    expect((await open(config, input)).files.map((f) => f.path)).toEqual(['Collection/'.repeat(16) + video.name])
    depth++
    await expect(open(config, input)).rejects.toMatchObject({ reason: 'invalid' })
  })

  it('allows 250 directories including the root with the same filename in distinct folders', async () => {
    const { share, open } = setup()
    const dirs = Array.from({ length: 249 }, (_, i) => ({ ...folder, name: String(i), id: String(i) }))
    share.list = async (id) => ({
      items: id === share.rootId ? dirs : [{ ...video, id: `file-${id}` }],
      next: null,
    })
    const { files } = await open(config, input)
    expect(files).toHaveLength(249)
    expect(files.at(-1)).toMatchObject({ path: '248/Film.mkv', id: 'file-248' })
    dirs.push(folder)
    share.list = vi.fn(async () => ({ items: dirs, next: 'more' }))
    await expect(open(config, input)).rejects.toMatchObject({ reason: 'invalid' })
    expect(share.list).toHaveBeenCalledOnce()
  })

  it('counts the full path including separators and accepts up to 1024 characters', async () => {
    const { share, open } = setup()
    const file = { ...video, name: 'a'.repeat(1024 - folder.name.length - 1) }
    share.list = async (id) => ({ items: id === share.rootId ? [folder] : [file], next: null })
    expect((await open(config, input)).files[0].path).toBe(`${folder.name}/${file.name}`)
    file.name += 'b'
    await expect(open(config, input)).rejects.toMatchObject({ reason: 'invalid' })
  })

  it('allows 5000 files across pages and counts folders separately', async () => {
    const { share, open } = setup()
    const files = Array.from({ length: 5000 }, (_, i) => ({ ...video, id: String(i), name: `${i}.mkv` }))
    share.list = async (id, cursor) => {
      if (id !== share.rootId) return { items: [], next: null }
      return cursor === null
        ? { items: files.slice(0, 2500), next: 'more' }
        : { items: [...files.slice(2500), folder], next: null }
    }
    const result = await open(config, input)
    expect(result.files).toHaveLength(5000)
    expect(result.files.at(-1)?.path).toBe('4999.mkv')
    files.push(video)
    await expect(open(config, input)).rejects.toMatchObject({ reason: 'invalid' })
  })
})

describe('reconciling a copy', () => {
  it('pins the saved id before reading the remote directory, even if the caller changes its checkpoint', async () => {
    const { api, open, disk, rename } = setup()
    const session = await open(config, input)
    const progress: CopyProgress = { phase: 'saved', id: copy.id }
    disk.push({ ...copy, id: 'unrelated' })
    api.list = async () => {
      progress.id = 'unrelated'
      return { items: disk, next: null }
    }
    const checkpoint = vi.fn()
    await expect(session.copy(session.files[0], key, progress, checkpoint)).rejects.toMatchObject({
      reason: 'conflict',
    })
    expect(rename).not.toHaveBeenCalled()
    expect(checkpoint).not.toHaveBeenCalled()
  })

  it('does not checkpoint or save over an existing target, even when the original name is free', async () => {
    const { open, save, rename, disk } = setup()
    const { files, copy } = await open(config, input)
    disk.push({ ...video, name: key })
    const checkpoint = vi.fn()
    await expect(copy(files[0], key, undefined, checkpoint)).rejects.toMatchObject({ reason: 'conflict' })
    expect(checkpoint).not.toHaveBeenCalled()
    expect(save).not.toHaveBeenCalled()
    expect(rename).not.toHaveBeenCalled()
  })

  it('only marks the saved id verified once the renamed file is visible', async () => {
    const { open, save, rename, disk } = setup()
    const session = await open(config, input)
    const file = session.files[0]
    rename.mockResolvedValueOnce(undefined)
    const checkpoint = vi.fn()
    await expect(session.copy(file, key, undefined, checkpoint)).rejects.toMatchObject({ reason: 'pending' })
    expect(checkpoint.mock.calls).toEqual([[{ phase: 'saving' }], [{ phase: 'saved', id: copy.id }]])
    disk[0].name = key
    await session.copy(file, key, { phase: 'saved', id: copy.id }, checkpoint)
    expect(checkpoint).toHaveBeenLastCalledWith({ phase: 'verified', id: copy.id })
    expect(save).toHaveBeenCalledOnce()
    expect(rename).toHaveBeenCalledOnce()
  })

  it('only reads on verified retries, including when the target disappears but the original name exists', async () => {
    const { open, save, rename, disk } = setup()
    const session = await open(config, input)
    const file = session.files[0]
    const verified = { phase: 'verified', id: copy.id } as const
    const checkpoint = vi.fn()
    disk.push({ ...copy, name: key })
    await session.copy(file, key, verified, checkpoint)
    disk[0].name = copy.name
    await expect(session.copy(file, key, verified, checkpoint)).rejects.toMatchObject({ reason: 'pending' })
    expect(checkpoint).not.toHaveBeenCalled()
    expect(save).not.toHaveBeenCalled()
    expect(rename).not.toHaveBeenCalled()
  })

  it.each([{ folder: true }, { sizeBytes: 1 }])('refuses a changed copy at every checkpoint (%j)', async (patch) => {
    const { open, save, rename, disk } = setup()
    const session = await open(config, input)
    const file = session.files[0]
    const checkpoint = vi.fn()
    disk.push({ ...copy, ...patch })
    for (const phase of ['saving', 'saved', 'verified'] as const) {
      if (phase === 'verified') disk[0].name = key
      const previous = phase === 'saving' ? { phase } : { phase, id: copy.id }
      await expect(session.copy(file, key, previous, checkpoint)).rejects.toMatchObject({ reason: 'conflict' })
    }
    expect(checkpoint).not.toHaveBeenCalled()
    expect(save).not.toHaveBeenCalled()
    expect(rename).not.toHaveBeenCalled()
  })
})

it('uses the default transport only for the provider request and disables redirects', async () => {
  const { api, share } = setup()
  const transport = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response())
  try {
    const open = openDriveShare((context) => ({
      ...api,
      async openShare({ code }) {
        await context.fetch('https://api.example/share', { method: 'POST', body: code })
        return share
      },
    }))
    await open(config, input)
    expect(transport).toHaveBeenCalledOnce()
    expect(transport).toHaveBeenCalledWith(
      'https://api.example/share',
      expect.objectContaining({ method: 'POST', body: 'test', redirect: 'manual' }),
    )
  } finally {
    transport.mockRestore()
  }
})

describe('copy identity [spec: cloud-drives/copy]', () => {
  it('pins the provider receipt before listing and never renames a different file of the same size', async () => {
    const { open, save, rename, disk } = setup()
    const session = await open(config, input)
    const checkpoint = vi.fn()
    save.mockImplementationOnce(async () => {
      disk.push({ ...copy, id: 'other' })
      return new Map([[video.id, copy.id]])
    })
    await expect(session.copy(session.files[0], key, undefined, checkpoint)).rejects.toMatchObject({
      reason: 'conflict',
    })
    expect(checkpoint.mock.calls).toEqual([[{ phase: 'saving' }], [{ phase: 'saved', id: copy.id }]])
    expect(rename).not.toHaveBeenCalled()
    disk.length = 0
    await expect(
      session.copy(session.files[0], key, { phase: 'saved', id: copy.id }, checkpoint),
    ).rejects.toMatchObject({ reason: 'pending' })
    disk.push({ ...copy, digest: { ...video.digest, value: video.digest.value.toUpperCase() } })
    await session.copy(session.files[0], key, { phase: 'saved', id: copy.id }, checkpoint)
    expect(save).toHaveBeenCalledOnce()
    expect(rename).toHaveBeenCalledOnce()
    expect(checkpoint).toHaveBeenLastCalledWith({ phase: 'verified', id: copy.id })
  })
  it('rejects mismatched content even with the right name, length and saved id', async () => {
    const { open, save, rename, disk } = setup()
    const session = await open(config, input)
    const unrelated = { ...copy, digest: { ...video.digest, value: 'b'.repeat(32) } }
    save.mockImplementationOnce(async () => {
      disk.push(unrelated)
    })
    const checkpoint = vi.fn()
    for (const previous of [
      undefined,
      { phase: 'saving' },
      { phase: 'saved', id: copy.id },
      { phase: 'verified', id: copy.id },
    ] as const) {
      if (previous?.phase === 'verified') unrelated.name = key
      await expect(session.copy(session.files[0], key, previous, checkpoint)).rejects.toMatchObject({
        reason: 'conflict',
      })
    }
    expect(save).toHaveBeenCalledOnce()
    expect(rename).not.toHaveBeenCalled()
    expect(checkpoint.mock.calls).toEqual([[{ phase: 'saving' }]])
  })
  it('does not infer a lost save from an unprovable same-name entry', async () => {
    for (const [source, target] of [
      [undefined, video.digest],
      [video.digest, undefined],
      [video.digest, { algorithm: 'sha1' as const, value: video.digest.value }],
    ] as const) {
      const { open, save, rename, share, disk } = setup()
      share.list = async () => ({ items: [{ ...video, digest: source }], next: null })
      const session = await open(config, input)
      disk.push({ ...copy, digest: target })
      const checkpoint = vi.fn()
      const incomplete = { phase: 'saving', id: copy.id } as const
      await expect(session.copy(session.files[0], key, incomplete, checkpoint)).rejects.toMatchObject({
        reason: 'pending',
      })
      expect(checkpoint).not.toHaveBeenCalled()
      expect(save).not.toHaveBeenCalled()
      expect(rename).not.toHaveBeenCalled()
    }
  })
})

it('[spec: cloud-drives/copy] reopens the share with the same storage authorization before copying', async () => {
  const { api, save } = setup()
  const client = () => api
  const [source] = await listShareFiles(client)(config, input)
  await transferShare(client)(config, { ...input, source, targetKey: key, checkpoint: vi.fn() })
  expect(api.openShare).toHaveBeenCalledTimes(2)
  expect(save).toHaveBeenCalledWith('folder', [video], 'target')
})

it('[spec: requests/share-downloads] reads one share file through the drive download and refuses unrelated hosts', async () => {
  const { api, share } = setup()
  const client = () => api
  const source = (await listShareFiles(client)(config, input))[0]
  expect(source.path).toBe('Collection/Film.mkv')

  vi.mocked(share.download!).mockResolvedValue({ url: 'https://dl.quark.cn/file', headers: {} })
  const request = await readShareFile(client)(config, { ...input, file: source })
  expect(request).toEqual({ url: 'https://dl.quark.cn/file', headers: {} })
  expect(share.download).toHaveBeenCalledWith(expect.objectContaining({ id: video.id }))
  expect(api.download).not.toHaveBeenCalled()

  vi.mocked(share.download!).mockResolvedValue({ url: 'http://dl.quark.cn/file', headers: {} })
  await expect(readShareFile(client)(config, { ...input, file: source })).rejects.toMatchObject({ reason: 'invalid' })

  await expect(readShareFile(client)(config, { ...input, file: { ...source, id: 'missing' } })).rejects.toMatchObject({
    reason: 'share',
  })
})

it('[spec: requests/share-downloads] refuses a share whose drive exposes no share download', async () => {
  const { api, share } = setup()
  delete share.download
  const client = () => api
  const source = (await listShareFiles(client)(config, input))[0]
  await expect(readShareFile(client)(config, { ...input, file: source })).rejects.toMatchObject({ reason: 'share' })
})
