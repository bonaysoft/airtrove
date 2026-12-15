import { MetadataBusyError, ResourceNotFoundError } from '@server/kernel/errors'
import { describe, expect, it, vi } from 'vitest'
import type { JellyfinGatewayDeps } from './jellyfin'
import { createJellyfinLyrics } from './jellyfin'

const readTrackLyrics = vi.hoisted(() => vi.fn())
vi.mock('../usecases/lyrics', () => ({ readTrackLyrics }))

describe('lyrics for Jellyfin clients', () => {
  const itemsWithout = vi.fn(async () => new Set(['item-2']))
  const lyrics = createJellyfinLyrics({ trackLyricsRepo: { itemsWithout } } as never as JellyfinGatewayDeps, 'secret')

  it('names the tracks known to have none and reads a file by its id', async () => {
    await expect(lyrics.missing(['item-1', 'item-2'])).resolves.toEqual(new Set(['item-2']))
    readTrackLyrics.mockResolvedValueOnce({ source: 'tags', synced: false, text: 'Words' })
    await expect(lyrics.read('file-1')).resolves.toEqual({ text: 'Words' })
    expect(readTrackLyrics).toHaveBeenCalledWith(expect.anything(), 'secret', 'file-1')
  })

  it('answers none for a song with no lyrics and passes other failures on', async () => {
    readTrackLyrics.mockRejectedValueOnce(new ResourceNotFoundError('none'))
    await expect(lyrics.read('file-1')).resolves.toBeNull()
    readTrackLyrics.mockRejectedValueOnce(new MetadataBusyError(30))
    await expect(lyrics.read('file-1')).rejects.toBeInstanceOf(MetadataBusyError)
  })
})
