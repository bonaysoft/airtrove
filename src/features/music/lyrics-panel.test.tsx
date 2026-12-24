import type { LibraryTrack } from '@shared/types/library'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { fireEvent, render, screen } from '@testing-library/react'
import { HttpResponse, http } from 'msw'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { MusicPlayer } from '@/app/providers/music-player'
import { server } from '@/test/msw'
import { LyricsPanel } from './lyrics-panel'

const player = vi.hoisted(() => ({ current: null as unknown, position: 0, seek: vi.fn() }))
vi.mock('@/app/providers/music-player', () => ({ useMusicPlayer: () => player as unknown as MusicPlayer }))

const TRACK_ID = 'a'.repeat(32)

function answer(status: number, body?: object) {
  server.use(
    http.get(`*/api/music-library/tracks/${TRACK_ID}/lyrics`, () =>
      body ? HttpResponse.json(body, { status }) : HttpResponse.json({ status }, { status }),
    ),
  )
}

function show() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  const view = () => (
    <QueryClientProvider client={client}>
      <LyricsPanel onClose={() => {}} />
    </QueryClientProvider>
  )
  const result = render(view())
  return { rerender: () => result.rerender(view()) }
}

describe('the lyrics panel [spec: music/lyrics/follow-playback]', () => {
  beforeEach(() => {
    player.current = { id: TRACK_ID, title: '逆光' } as LibraryTrack
    player.position = 0
    player.seek.mockReset()
  })

  it('marks the line being sung, moves with playback and plays from a chosen line', async () => {
    answer(200, {
      source: 'netease',
      synced: true,
      text: '[00:01.00]第一行\n[00:05.50]第二行\n[00:09.00]第三行',
      translation: '[00:05.50]Line two',
    })
    player.position = 6
    const { rerender } = show()
    expect(await screen.findByRole('button', { name: /第二行/ })).toHaveAttribute('aria-current', 'true')
    expect(screen.getByText('Line two')).toBeInTheDocument()
    expect(screen.getByText('Lyrics from NetEase Cloud Music')).toBeInTheDocument()
    player.position = 9.2
    rerender()
    expect(screen.getByRole('button', { name: '第三行' })).toHaveAttribute('aria-current', 'true')
    expect(screen.getByRole('button', { name: /第二行/ })).not.toHaveAttribute('aria-current')
    fireEvent.click(screen.getByRole('button', { name: '第一行' }))
    expect(player.seek).toHaveBeenCalledWith(1)
  })

  it('shows plain lyrics as text', async () => {
    answer(200, { source: 'tags', synced: false, text: 'First line\nSecond line' })
    show()
    expect(await screen.findByText(/First line\s+Second line/)).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'First line' })).toBeNull()
    expect(screen.getByText("Lyrics from the song file's tags")).toBeInTheDocument()
  })

  it('says so when a song has none', async () => {
    answer(404)
    show()
    expect(await screen.findByText('No lyrics were found for this song')).toBeInTheDocument()
  })

  it('says so when the lyrics cannot be read', async () => {
    answer(503)
    show()
    expect(await screen.findByText('The lyrics cannot be read right now. Try again later.')).toBeInTheDocument()
  })
})
