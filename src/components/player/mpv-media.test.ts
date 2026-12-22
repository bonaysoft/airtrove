import { afterEach, describe, expect, it, vi } from 'vitest'
import { MpvMedia } from './mpv-media'

function fakeDesktop() {
  const listeners = new Map<string, Set<(...args: unknown[]) => void>>()
  const signal = (name: string) => ({
    connect: (listener: (...args: unknown[]) => void) => {
      if (!listeners.has(name)) listeners.set(name, new Set())
      listeners.get(name)?.add(listener)
    },
    disconnect: (listener: (...args: unknown[]) => void) => listeners.get(name)?.delete(listener),
  })
  const player = {
    load: vi.fn(),
    play: vi.fn(),
    pause: vi.fn(),
    stop: vi.fn(),
    seekTo: vi.fn(),
    setVolume: vi.fn(),
    setMuted: vi.fn(),
    setPlaybackRate: vi.fn(),
    setAudioStream: vi.fn(),
    setSubtitleStream: vi.fn(),
    setVideoRectangle: vi.fn(),
    ...Object.fromEntries(
      ['playing', 'paused', 'finished', 'error', 'buffering', 'positionUpdate', 'updateDuration'].map((name) => [
        name,
        signal(name),
      ]),
    ),
  }
  const desktop = window as { NativeShell?: unknown; apiPromise?: unknown }
  desktop.NativeShell = {}
  desktop.apiPromise = Promise.resolve({ player })
  return {
    player,
    cleanup: () => {
      delete desktop.NativeShell
      delete desktop.apiPromise
    },
  }
}

afterEach(() => vi.restoreAllMocks())

describe('MpvMedia streams', () => {
  it('sets the picked streams once and passes them on reload and a new source [spec: playback/embedded-tracks]', async () => {
    const { player, cleanup } = fakeDesktop()
    const media = new MpvMedia()
    try {
      const video = document.createElement('video')
      Object.defineProperty(video, 'textTracks', { configurable: true, value: new EventTarget() })
      media.attach(video)
      media.src = 'https://app.test/api/play-addresses/t/Dune.mkv'
      await vi.waitFor(() => expect(player.load).toHaveBeenCalledTimes(1))
      expect(player.load).toHaveBeenLastCalledWith(
        'https://app.test/api/play-addresses/t/Dune.mkv',
        { startMilliseconds: 0, autoplay: true },
        expect.objectContaining({ type: 'video' }),
        1,
        -1,
      )

      media.audioStream = 2
      media.audioStream = 2
      media.subtitleStream = 1
      media.subtitleStream = 1
      expect(player.setAudioStream).toHaveBeenCalledExactlyOnceWith(2)
      expect(player.setSubtitleStream).toHaveBeenCalledExactlyOnceWith(1)

      player.load.mockClear()
      media.load()
      expect(player.load).toHaveBeenCalledWith(
        'https://app.test/api/play-addresses/t/Dune.mkv',
        { startMilliseconds: 0, autoplay: true },
        expect.objectContaining({ type: 'video' }),
        2,
        1,
      )

      player.load.mockClear()
      media.src = 'https://app.test/api/play-addresses/t/Other.mkv'
      expect(player.load).toHaveBeenCalledWith(
        'https://app.test/api/play-addresses/t/Other.mkv',
        { startMilliseconds: 0, autoplay: true },
        expect.objectContaining({ type: 'video' }),
        2,
        1,
      )
      media.detach()
    } finally {
      media.destroy()
      cleanup()
    }
  })
})
