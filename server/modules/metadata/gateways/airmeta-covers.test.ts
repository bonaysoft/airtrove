import { describe, expect, it } from 'vitest'
import { edgeCoverUrl, readAirMetaAnswer } from './airmeta-covers'

const RELEASE = '30702389-5c67-4438-9ea0-2351c8de0f1d'
const AIRMETA = 'https://airmeta.example'

describe('covers from the edge [spec: music/library/covers-from-the-edge]', () => {
  it.each([
    `release/${RELEASE}/front`,
    `release-group/${RELEASE}/front-250`,
    `release/${RELEASE}/back-1200`,
    `release/${RELEASE}/43287476628.jpg`,
    `release/${RELEASE}/43287476628-500.jpg`,
  ])('reads the archive image %s from AirMeta', (path) => {
    expect(edgeCoverUrl(`https://coverartarchive.org/${path}`, AIRMETA)).toBe(`${AIRMETA}/api/music/covers/${path}`)
  })

  it.each([
    `https://coverartarchive.org/release/${RELEASE}`,
    `https://coverartarchive.org/release/${RELEASE}/front-100`,
    'https://coverartarchive.org/release-group/kid-a/front-250',
    'https://cdn-images.dzcdn.net/images/cover/abc/250x250-000000-80-0-0.jpg',
    'Radiohead',
  ])('leaves %s as it is', (value) => {
    expect(edgeCoverUrl(value, AIRMETA)).toBe(value)
  })

  it('maps every cover in an AirMeta answer to the AirMeta it came from', async () => {
    const answer = Response.json({
      title: 'OK Computer',
      coverArt: { frontUrl: `https://coverartarchive.org/release/${RELEASE}/front` },
      items: [{ imageUrl: `https://coverartarchive.org/release/${RELEASE}/front-250`, rank: 1 }],
    })
    expect(await readAirMetaAnswer(answer, `${AIRMETA}/api/music/albums/x`)).toEqual({
      title: 'OK Computer',
      coverArt: { frontUrl: `${AIRMETA}/api/music/covers/release/${RELEASE}/front` },
      items: [{ imageUrl: `${AIRMETA}/api/music/covers/release/${RELEASE}/front-250`, rank: 1 }],
    })
  })
})
