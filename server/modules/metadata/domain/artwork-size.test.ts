import { describe, expect, it } from 'vitest'
import { artworkAtSize, artworkSizeForWidth } from './artwork-size'

const AIRMETA = 'https://airmeta.app.test'
const ALBUM = `${AIRMETA}/api/music/albums/01a27d59-4722-75df-ac12-fe60690b891e/cover?v=a027e3df17ce9513c135bb858ca31506`
const PORTRAIT = `${AIRMETA}/api/music/artists/01a27d59-4faa-70ff-9a8a-8c226866f909/portrait?v=8f0a167eb1d5015e24e1a49f2163e273`

describe('artwork size [spec: music/library/card-artwork-size]', () => {
  it('asks AirMeta for a size on its identity artwork address', () => {
    expect(artworkAtSize(ALBUM, 400)).toBe(`${ALBUM}&size=400`)
    expect(artworkAtSize(PORTRAIT, 1200)).toBe(`${PORTRAIT}&size=1200`)
    expect(artworkAtSize(`${AIRMETA}/api/music/albums/01a27d59-4722-75df-ac12-fe60690b891e/cover`, 250)).toBe(
      `${AIRMETA}/api/music/albums/01a27d59-4722-75df-ac12-fe60690b891e/cover?size=250`,
    )
  })

  it.each([
    `${AIRMETA}/api/music/covers/release-group/45de682f-86d4-4f0d-9ad5-082ad329811c/front-1200`,
    `${AIRMETA}/api/music/genres/rock/cover`,
    'https://cdn-images.dzcdn.net/images/cover/3b43f946f6478daf5233a41414c34067/1000x1000-000000-80-0-0.jpg',
    'https://p3.music.126.net/OnG5T29lX_6sjMo2nDI7CA==/109951166275864323.jpg',
    'https://covers.example/old.jpg',
  ])('leaves %s as it is', (url) => {
    expect(artworkAtSize(url, 400)).toBe(url)
  })
})

describe('artwork size for a width', () => {
  it('picks the smallest AirMeta size that fits the width', () => {
    expect(artworkSizeForWidth(120)).toBe(250)
    expect(artworkSizeForWidth(250)).toBe(250)
    expect(artworkSizeForWidth(300)).toBe(400)
    expect(artworkSizeForWidth(400)).toBe(400)
    expect(artworkSizeForWidth(500)).toBe(640)
    expect(artworkSizeForWidth(780)).toBe(1200)
    expect(artworkSizeForWidth(4000)).toBe(1200)
  })

  it('names no size when the client names no width', () => {
    expect(artworkSizeForWidth(0)).toBeNull()
    expect(artworkSizeForWidth(Number.NaN)).toBeNull()
  })
})
