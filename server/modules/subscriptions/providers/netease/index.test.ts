import { afterEach, describe, expect, it, vi } from 'vitest'
import { neteaseProfiles, parseProfileQuery } from '.'
import { eapiRequest, weapiRequest } from './client'

vi.mock('./client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./client')>()),
  weapiRequest: vi.fn(),
  eapiRequest: vi.fn(),
}))

const weapi = vi.mocked(weapiRequest)
const eapi = vi.mocked(eapiRequest)

afterEach(() => vi.resetAllMocks())

const profile = { userId: 32953014, nickname: '网易云音乐', avatarUrl: 'https://p1.music.126.net/avatar.jpg' }

describe('Netease profile lookup', () => {
  it.each([
    ['https://music.163.com/#/user/home?id=32953014', '32953014'],
    ['https://music.163.com/user/home?id=32953014', '32953014'],
    ['https://y.music.163.com/m/user?id=32953014&userid=1', '32953014'],
    ['  32953014 ', '32953014'],
  ])('reads the user id in %s', (input, userId) => {
    expect(parseProfileQuery(input)).toEqual({ type: 'user', userId })
  })

  it.each([
    ['网易云音乐', { type: 'nickname', nickname: '网易云音乐' }],
    ['https://music.163.com/#/playlist?id=1', null],
    ['https://music.163.com/#/user/home?id=abc', null],
    ['https://example.com/user/home?id=1', null],
    ['   ', null],
  ])('reads %s as %j', (input, query) => {
    expect(parseProfileQuery(input)).toEqual(query)
  })

  it('verifies a profile link with the user detail', async () => {
    weapi.mockResolvedValueOnce({ code: 200, profile })

    const found = await neteaseProfiles.findProfile('https://music.163.com/#/user/home?id=32953014')

    expect(found).toEqual([
      { externalAccountId: '32953014', displayName: '网易云音乐', avatarUrl: 'https://p1.music.126.net/avatar.jpg' },
    ])
    expect(weapi).toHaveBeenCalledWith('/weapi/v1/user/detail/32953014', {})
    expect(eapi).not.toHaveBeenCalled()
  })

  it('finds nothing for a user id NetEase does not know', async () => {
    weapi.mockResolvedValueOnce({ code: 404, message: 'user not found' })

    await expect(neteaseProfiles.findProfile('1')).resolves.toEqual([])
  })

  it('searches users by nickname', async () => {
    eapi.mockResolvedValueOnce({
      code: 200,
      result: { userprofiles: [profile, { userId: 2, nickname: '网易云音乐小秘书' }, {}] },
    })

    const found = await neteaseProfiles.findProfile('网易云音乐')

    expect(found).toEqual([
      { externalAccountId: '32953014', displayName: '网易云音乐', avatarUrl: 'https://p1.music.126.net/avatar.jpg' },
      { externalAccountId: '2', displayName: '网易云音乐小秘书', avatarUrl: null },
    ])
    expect(eapi).toHaveBeenCalledWith('/api/cloudsearch/pc', expect.objectContaining({ s: '网易云音乐', type: 1002 }))
    expect(weapi).not.toHaveBeenCalled()
  })

  it('does not ask NetEase about a link to something other than a user', async () => {
    await expect(neteaseProfiles.findProfile('https://music.163.com/#/playlist?id=1')).resolves.toEqual([])
    expect(weapi).not.toHaveBeenCalled()
    expect(eapi).not.toHaveBeenCalled()
  })
})

describe('Netease profile playlists', () => {
  it("pages through a profile's public playlists without looking up an account", async () => {
    weapi
      .mockResolvedValueOnce({
        more: true,
        playlist: [{ id: 1, name: 'Liked', trackCount: 3, creator: { nickname: 'Owner' } }],
      })
      .mockResolvedValueOnce({ more: false, playlist: [{ id: 2, name: 'Followed' }] })

    const playlists = await neteaseProfiles.listPlaylists('32953014')

    expect(playlists.map((item) => [item.externalId, item.title, item.ownerName])).toEqual([
      ['1', 'Liked', 'Owner'],
      ['2', 'Followed', null],
    ])
    expect(weapi.mock.calls).toEqual([
      ['/weapi/user/playlist', { uid: '32953014', limit: 100, offset: 0, includeVideo: true }],
      ['/weapi/user/playlist', { uid: '32953014', limit: 100, offset: 100, includeVideo: true }],
    ])
  })

  it('rejects a profile id that is not a NetEase user id', async () => {
    await expect(neteaseProfiles.listPlaylists('me')).rejects.toThrow('Netease profile id is invalid.')
    expect(weapi).not.toHaveBeenCalled()
  })
})

describe('Netease playlist tracks and releases', () => {
  it('reads every track of a playlist under its NetEase id, with its album place', async () => {
    weapi.mockResolvedValueOnce({ playlist: { trackIds: [{ id: 501 }, {}, { id: 502 }] } }).mockResolvedValueOnce({
      songs: [
        {
          id: 501,
          name: 'Sunrise',
          dt: 200_000,
          no: 2,
          cd: '01',
          ar: [{ name: 'Band' }, {}],
          al: { id: 77, name: 'Dawn', picUrl: 'https://p1.music.126.net/dawn.jpg' },
        },
        { id: 502, name: 'Dusk' },
        { name: 'No id' },
      ],
    })

    const tracks = await neteaseProfiles.listTracks('9001')

    expect(tracks).toEqual([
      {
        provider: 'netease',
        externalId: '501',
        title: 'Sunrise',
        artists: ['Band'],
        release: {
          externalId: '77',
          title: 'Dawn',
          artists: [],
          releaseDate: null,
          coverUrl: 'https://p1.music.126.net/dawn.jpg',
          discNumber: 1,
          trackNumber: 2,
        },
        coverUrl: 'https://p1.music.126.net/dawn.jpg',
        durationMs: 200_000,
      },
      {
        provider: 'netease',
        externalId: '502',
        title: 'Dusk',
        artists: [],
        release: null,
        coverUrl: null,
        durationMs: null,
      },
    ])
    expect(weapi.mock.calls).toEqual([
      ['/weapi/v6/playlist/detail', { id: '9001', n: 100_000, s: 8 }],
      ['/weapi/v3/song/detail', { c: JSON.stringify([{ id: 501 }, { id: 502 }]) }],
    ])
  })

  it('reads each release once with its artists and date', async () => {
    weapi.mockResolvedValueOnce({
      code: 200,
      album: { id: 77, name: 'Dawn', publishTime: Date.UTC(2024, 2, 2), artist: { name: 'Band' }, picUrl: 'cover' },
    })

    await expect(neteaseProfiles.getReleases(['77', '77'])).resolves.toEqual([
      { externalId: '77', title: 'Dawn', artists: ['Band'], releaseDate: '2024-03-02', coverUrl: 'cover' },
    ])
    expect(weapi).toHaveBeenCalledOnce()
    expect(weapi).toHaveBeenCalledWith('/weapi/v1/album/77', {})
  })

  it('fails a release NetEase does not return, and refuses an id that is not a NetEase id', async () => {
    weapi.mockResolvedValueOnce({ code: 404, message: 'album not found' })
    await expect(neteaseProfiles.getReleases(['1'])).rejects.toThrow(
      'Netease failed to load release 1 (code 404: album not found).',
    )
    await expect(neteaseProfiles.getReleases(['x'])).rejects.toThrow('Netease release id is invalid.')
  })
})
