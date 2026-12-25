import type { EmbeddedTrack, ExternalSubtitle } from '@shared/types/library'
import type { MediaDetails, MediaSeasonDetails } from '@shared/types/metadata'
import type { PlaybackReport, PlaybackState } from '@shared/types/shelf'
import type { MediaFileTech, MediaVersion, SeasonAvailability } from '@shared/types/views'
import { act, fireEvent, screen, waitFor, within } from '@testing-library/react'
import { HttpResponse, http } from 'msw'
import { afterEach, beforeAll, describe, expect, it, onTestFinished, vi } from 'vitest'
import { server } from '@/test/msw'
import { noAvailability, renderApp } from '@/test/render-app'

const subtitleCues = new Map<string, Array<{ id: string; startTime: number; endTime: number; text: string }>>()

class FakeTextTrack extends EventTarget {
  readonly activeCues = [] as unknown as TextTrackCueList
  get cues() {
    return (subtitleCues.get(this.element.getAttribute('src') ?? '') ?? []) as unknown as TextTrackCueList
  }
  #mode: TextTrackMode = 'disabled'
  constructor(
    readonly element: HTMLTrackElement,
    private readonly list: FakeTextTrackList,
  ) {
    super()
  }
  get id() {
    return this.element.id
  }
  get kind() {
    return this.element.kind
  }
  get label() {
    return this.element.label
  }
  get language() {
    return this.element.srclang
  }
  get mode() {
    return this.#mode
  }
  set mode(value: TextTrackMode) {
    if (value === this.#mode) return
    this.#mode = value
    queueMicrotask(() => this.list.dispatchEvent(new Event('change')))
  }
}

class FakeTextTrackList extends EventTarget {
  [index: number]: FakeTextTrack
  length = 0
  readonly #tracks = new Map<HTMLTrackElement, FakeTextTrack>()
  constructor(private readonly media: HTMLMediaElement) {
    super()
  }
  sync(): this {
    const elements = [...this.media.querySelectorAll('track')]
    for (let index = 0; index < this.length; index++) delete this[index]
    elements.forEach((element, index) => {
      let track = this.#tracks.get(element)
      if (!track) {
        track = new FakeTextTrack(element, this)
        this.#tracks.set(element, track)
      }
      this[index] = track
    })
    this.length = elements.length
    return this
  }
  getTrackById(id: string) {
    return [...this.#tracks.values()].find((track) => track.id === id) ?? null
  }
  *[Symbol.iterator]() {
    for (let index = 0; index < this.length; index++) yield this[index] as FakeTextTrack
  }
}

const DUNE = 693134
const SEVERANCE = 95396

const media = { duration: 6000 }

interface FakeAudioTrack {
  id: string
  kind?: string
  label: string
  language: string
  enabled: boolean
}

type FakeAudioTrackSpec = Omit<FakeAudioTrack, 'enabled'> & { enabled?: boolean }

let fakeAudioTracks: {
  tracks: FakeAudioTrack[]
  list: EventTarget & { length: number; [Symbol.iterator](): Iterator<FakeAudioTrack> }
} | null = null

function setFakeAudioTracks(specs: FakeAudioTrackSpec[] | null): FakeAudioTrack[] {
  if (!specs) {
    fakeAudioTracks = null
    return []
  }
  const tracks: FakeAudioTrack[] = []
  const list = Object.assign(new EventTarget(), {
    get length() {
      return tracks.length
    },
    *[Symbol.iterator]() {
      for (const track of tracks) yield track
    },
  })
  for (const spec of specs) {
    let enabled = spec.enabled ?? false
    tracks.push({
      id: spec.id,
      ...(spec.kind ? { kind: spec.kind } : {}),
      label: spec.label,
      language: spec.language,
      get enabled() {
        return enabled
      },
      set enabled(value: boolean) {
        if (value === enabled) return
        enabled = value
        list.dispatchEvent(new Event('change'))
      },
    })
  }
  fakeAudioTracks = { tracks, list }
  return tracks
}

beforeAll(() => {
  const state = new WeakMap<HTMLMediaElement, { time: number; paused: boolean }>()
  const of = (element: HTMLMediaElement) => {
    if (!state.has(element)) state.set(element, { time: 0, paused: true })
    return state.get(element) as { time: number; paused: boolean }
  }
  const trackLists = new WeakMap<HTMLMediaElement, FakeTextTrackList>()
  const audioLists = new WeakMap<HTMLMediaElement, EventTarget>()
  const noTracks = (element: HTMLMediaElement) => {
    if (!audioLists.has(element))
      audioLists.set(element, Object.assign(new EventTarget(), { length: 0, *[Symbol.iterator]() {} }))
    return audioLists.get(element)
  }
  Object.defineProperties(HTMLMediaElement.prototype, {
    readyState: { configurable: true, get: () => HTMLMediaElement.HAVE_METADATA },
    error: { configurable: true, get: () => null },
    buffered: { configurable: true, get: () => ({ length: 0, start: () => 0, end: () => 0 }) },
    seekable: { configurable: true, get: () => ({ length: 1, start: () => 0, end: () => media.duration }) },
    audioTracks: {
      configurable: true,
      get(this: HTMLMediaElement) {
        return fakeAudioTracks ? fakeAudioTracks.list : noTracks(this)
      },
    },
    currentTime: {
      configurable: true,
      get(this: HTMLMediaElement) {
        return of(this).time
      },
      set(this: HTMLMediaElement, value: number) {
        of(this).time = value
        queueMicrotask(() => this.dispatchEvent(new Event('seeked')))
      },
    },
    duration: { configurable: true, get: () => media.duration },
    paused: {
      configurable: true,
      get(this: HTMLMediaElement) {
        return of(this).paused
      },
    },
    ended: { configurable: true, get: () => false },
    play: {
      configurable: true,
      value(this: HTMLMediaElement) {
        of(this).paused = false
        this.dispatchEvent(new Event('play'))
        this.dispatchEvent(new Event('playing'))
        return Promise.resolve()
      },
    },
    pause: {
      configurable: true,
      value(this: HTMLMediaElement) {
        of(this).paused = true
        this.dispatchEvent(new Event('pause'))
      },
    },
    textTracks: {
      configurable: true,
      get(this: HTMLMediaElement) {
        let list = trackLists.get(this)
        if (!list) {
          list = new FakeTextTrackList(this)
          trackLists.set(this, list)
        }
        return list.sync()
      },
    },
  })
  Object.defineProperty(document, 'pictureInPictureEnabled', { configurable: true, value: true })
  Object.defineProperty(HTMLVideoElement.prototype, 'requestPictureInPicture', {
    configurable: true,
    value: () => Promise.reject(new Error('jsdom has no picture in picture')),
  })
  HTMLElement.prototype.setPointerCapture = () => {}
  HTMLElement.prototype.releasePointerCapture = () => {}
})

afterEach(() => {
  vi.restoreAllMocks()
  vi.useRealTimers()
  media.duration = 6000
  subtitleCues.clear()
  setFakeAudioTracks(null)
  window.localStorage.removeItem('player')
})

describe('web player', () => {
  it('plays full screen with tracks, a scrub preview and keyboard control [spec: playback/web-player]', async () => {
    const reports = serveFilm({ subtitles: [subtitle('sub-zh', 'zh', '简体中文', true)] })
    renderApp(`/watch/movie/${DUNE}?file=f-1080`, { role: 'user' })

    const video = (await screen.findByLabelText('Dune: Part Two', { selector: 'video' })) as HTMLVideoElement
    expect(video).toHaveAttribute('src', '/api/media-files/f-1080/stream')
    await waitFor(() => expect(video.querySelector('track')).toHaveAttribute('src', '/api/subtitles/sub-zh/vtt'))
    expect(screen.getByLabelText('Getting it ready…')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Back 10 seconds' })).toBeNull()
    Object.defineProperty(video, 'readyState', { configurable: true, value: HTMLMediaElement.HAVE_ENOUGH_DATA })
    fireEvent(video, new Event('loadedmetadata'))
    fireEvent(video, new Event('canplay'))
    await act(() => video.play())
    await waitFor(() => expect(screen.queryByLabelText('Getting it ready…')).toBeNull())
    expect(screen.getByRole('button', { name: 'Back 10 seconds' })).toBeInTheDocument()

    const tracksButton = screen.getByRole('button', { name: 'Audio and subtitles' })
    await waitFor(() => expect(tracksButton).toHaveTextContent('简体中文'))
    fireEvent.click(tracksButton)
    const subtitles = screen.getByRole('region', { name: 'Subtitles' })
    expect(within(subtitles).getByRole('menuitemradio', { name: /简体中文/ })).toHaveAttribute('aria-checked', 'true')
    expect(within(subtitles).getByRole('menuitemradio', { name: /简体中文/ })).toHaveTextContent('External SRT')
    expect(within(screen.getByRole('region', { name: 'Audio' })).getByRole('menuitemradio')).toHaveTextContent(
      'Default audio',
    )
    fireEvent.click(within(subtitles).getByRole('menuitemradio', { name: 'Off' }))
    await waitFor(() => expect(tracksButton).toHaveTextContent('Off'))
    fireEvent.keyDown(window, { key: 'c' })
    await waitFor(() => expect(tracksButton).toHaveTextContent('简体中文'))
    fireEvent.keyDown(window, { key: 'Escape' })
    expect(screen.queryByRole('region', { name: 'Subtitles' })).toBeNull()

    fireEvent.keyDown(window, { key: 'ArrowRight' })
    expect(video.currentTime).toBe(10)
    fireEvent.keyDown(window, { key: 'ArrowLeft' })
    fireEvent.keyDown(window, { key: 'ArrowLeft' })
    expect(video.currentTime).toBe(0)
    fireEvent.keyDown(window, { key: 'm' })
    expect(video.muted).toBe(true)
    fireEvent.keyDown(window, { key: 'ArrowUp' })
    fireEvent.keyDown(window, { key: 'f' })
    fireEvent.keyDown(window, { key: 'x' })

    const scrub = screen.getByRole('slider', { name: 'Playback position' })
    vi.spyOn(scrub, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 1000, 22))
    fireEvent.pointerMove(scrub, { clientX: 250 })
    expect(within(scrub).getByText('25:00')).toBeInTheDocument()
    expect(scrub.querySelector('video')).toHaveAttribute('src', '/api/media-files/f-1080/stream')
    fireEvent.pointerDown(scrub, { clientX: 500, pointerId: 1 })
    fireEvent.pointerUp(scrub, { pointerId: 1 })
    expect(video.currentTime).toBe(3000)
    fireEvent.keyDown(scrub, { key: 'ArrowRight' })
    fireEvent.pointerLeave(scrub)

    fireEvent.keyDown(window, { key: ' ' })
    expect(video.paused).toBe(true)
    await waitFor(() =>
      expect(reports.at(-1)).toEqual({ positionSeconds: 3010, durationSeconds: 6000, stopped: false }),
    )
    expect(screen.getByRole('button', { name: 'Picture in picture' })).toBeInTheDocument()
  })

  it('starts where the member stopped and saves the place when it closes [spec: playback/resume]', async () => {
    const reports = serveFilm({ playback: { positionSeconds: 46 * 60, durationSeconds: 6000, tracked: true } })
    const view = renderApp(`/watch/movie/${DUNE}`, { role: 'user' })

    const video = (await screen.findByLabelText('Dune: Part Two', { selector: 'video' })) as HTMLVideoElement
    fireEvent(video, new Event('loadedmetadata'))
    expect(video.currentTime).toBe(46 * 60)
    fireEvent(video, new Event('timeupdate'))
    expect(screen.getByText('46:00')).toBeInTheDocument()

    fireEvent.click(screen.getByRole('link', { name: 'Back' }))
    await waitFor(() => expect(view.router.state.location.pathname).toBe(`/movies/${DUNE}`))
    await waitFor(() => expect(reports).toContainEqual({ positionSeconds: 2760, durationSeconds: 6000, stopped: true }))
  })

  it('shows a title still downloading as arriving, with amber buffered stretches', async () => {
    serveFilm({ downloading: true })
    renderApp(`/watch/movie/${DUNE}`, { role: 'user' })

    const video = (await screen.findByLabelText('Dune: Part Two', { selector: 'video' })) as HTMLVideoElement
    expect(video).toHaveAttribute('src', '/api/downloads/dl-1/files/0/stream')
    expect(screen.getByText('Arriving · 62%')).toBeInTheDocument()
    fireEvent(video, new Event('loadedmetadata'))
    Object.defineProperty(video, 'buffered', {
      configurable: true,
      value: { length: 1, start: () => 0, end: () => 1200 },
    })
    fireEvent(video, new Event('progress'))
    const scrub = screen.getByRole('slider', { name: 'Playback position' })
    await waitFor(() => expect(scrub.querySelector('[style*="width: 20%"]')).toHaveClass('bg-in-flight/55'))
    vi.spyOn(scrub, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 1000, 22))
    fireEvent.pointerMove(scrub, { clientX: 100 })
    expect(within(scrub).getByText('10:00')).toBeInTheDocument()
    expect(scrub.querySelector('video')).toBeNull()
  })

  it('keeps each track list scrolling inside the screen, however many tracks there are [spec: playback/tracks-fit-screen]', async () => {
    const many = Array.from({ length: 30 }, (_, index) => subtitle(`sub-${index}`, 'zh', `简体中文 ${index + 1}`))
    serveFilm({ subtitles: many })
    renderApp(`/watch/movie/${DUNE}`, { role: 'user' })

    const video = (await screen.findByLabelText('Dune: Part Two', { selector: 'video' })) as HTMLVideoElement
    await act(() => video.play())
    fireEvent.click(await screen.findByRole('button', { name: 'Audio and subtitles' }))

    const subtitles = screen.getByRole('region', { name: 'Subtitles' })
    expect(within(subtitles).getAllByRole('menuitemradio')).toHaveLength(31)
    for (const column of [screen.getByRole('region', { name: 'Audio' }), subtitles]) {
      expect(column).toHaveClass('max-h-[60cqh]')
      expect(column).toHaveClass('overflow-y-auto')
    }
  })

  it('shows the loading player, poster and title bar, before it knows where to start [spec: playback/web-player]', async () => {
    serveFilm({})
    let release = () => {}
    server.use(
      http.get('/api/movie-playback-states/:tmdbId', async () => {
        await new Promise<void>((resolve) => {
          release = resolve
        })
        return HttpResponse.json(playbackState())
      }),
    )
    const { container } = renderApp(`/watch/movie/${DUNE}?file=f-1080`, { role: 'user' })
    expect(await screen.findByText('Dune: Part Two')).toBeInTheDocument()
    expect(screen.getByLabelText('Getting it ready…')).toBeInTheDocument()
    expect(container.querySelector('img')).toHaveAttribute('src', '/art/dune-backdrop.jpg')
    expect(screen.getByRole('link', { name: 'Back' })).toBeInTheDocument()
    release()
    expect(await screen.findByLabelText('Dune: Part Two', { selector: 'video' })).toHaveAttribute(
      'poster',
      '/art/dune-backdrop.jpg',
    )
  })

  it("shows the title's logo while it loads, and the spinner without one [spec: playback/web-player]", async () => {
    serveFilm({ logoUrl: '/art/dune-logo.png' })
    let release = () => {}
    server.use(
      http.get('/api/movie-playback-states/:tmdbId', async () => {
        await new Promise<void>((resolve) => {
          release = resolve
        })
        return HttpResponse.json(playbackState())
      }),
    )
    renderApp(`/watch/movie/${DUNE}?file=f-1080`, { role: 'user' })

    const before = await screen.findByRole('status', { name: 'Getting it ready…' })
    await waitFor(() => expect(before.querySelector('img')).toHaveAttribute('src', '/art/dune-logo.png'))
    release()
    const video = (await screen.findByLabelText('Dune: Part Two', { selector: 'video' })) as HTMLVideoElement
    const loading = screen.getByRole('status', { name: 'Getting it ready…' })
    const logo = loading.querySelector('img') as HTMLImageElement
    expect(logo).toHaveAttribute('src', '/art/dune-logo.png')
    expect(loading.querySelector('svg')).toBeNull()

    fireEvent.error(logo)
    await waitFor(() => expect(loading.querySelector('img')).toBeNull())
    expect(loading.querySelector('svg')).not.toBeNull()

    Object.defineProperty(video, 'readyState', { configurable: true, value: HTMLMediaElement.HAVE_ENOUGH_DATA })
    fireEvent(video, new Event('loadedmetadata'))
    fireEvent(video, new Event('canplay'))
    await act(() => video.play())
    await waitFor(() => expect(screen.queryByRole('status', { name: 'Getting it ready…' })).toBeNull())
  })

  it('goes back to the page it was opened from, without adding that page again [spec: playback/web-player]', async () => {
    serveFilm({})
    const view = renderApp(`/movies/${DUNE}`, { role: 'user' })
    await act(() => view.router.navigate(`/watch/movie/${DUNE}?file=f-1080`))
    await screen.findByLabelText('Dune: Part Two', { selector: 'video' })
    fireEvent.click(screen.getByRole('link', { name: 'Back' }))
    await waitFor(() => expect(view.router.state.location.pathname).toBe(`/movies/${DUNE}`))
    expect(view.router.state.historyAction).toBe('POP')
  })

  it('says when the browser cannot play the chosen version', async () => {
    serveFilm({ tech: { ...mp4, container: 'mkv', videoCodec: 'hevc' } })
    renderApp(`/watch/movie/${DUNE}`, { role: 'user' })
    expect(await screen.findByText(/Your browser cannot play this version/)).toBeInTheDocument()
  })

  it('plays every format through mpv in Jellyfin Desktop, under the same controls [spec: playback/jellyfin-desktop-mpv]', async () => {
    const reports = serveFilm({
      tech: { ...mp4, container: 'mkv', videoCodec: 'hevc' },
      subtitles: [subtitle('sub-zh', 'zh', '简体中文', true)],
    })
    const mpv = fakeJellyfinDesktop()
    const view = renderApp(`/watch/movie/${DUNE}`, { role: 'user' })

    const video = (await screen.findByLabelText('Dune: Part Two', { selector: 'video' })) as HTMLVideoElement
    expect(video).not.toHaveAttribute('src')
    await waitFor(() =>
      expect(mpv.load).toHaveBeenCalledWith(
        'https://app.test/api/play-addresses/t/Dune.mkv',
        { startMilliseconds: 0, autoplay: true },
        expect.objectContaining({ type: 'video' }),
        1,
        -1,
      ),
    )
    expect(mpv.setVideoRectangle).toHaveBeenCalledWith(0, 0, 0, 0)
    expect(document.documentElement).not.toHaveClass('mpv-video')
    expect(video).toHaveAttribute('poster', '/art/dune-backdrop.jpg')
    expect(screen.queryByText(/Your browser cannot play this version/)).toBeNull()
    await waitFor(() => expect(video.querySelector('track')).toHaveAttribute('src', '/api/subtitles/sub-zh/vtt'))

    act(() => {
      mpv.emit('updateDuration', 6_000_000)
      mpv.emit('playing')
      mpv.emit('positionUpdate', 61_000)
    })
    expect((await screen.findAllByRole('button', { name: 'Pause' })).length).toBeGreaterThan(0)
    expect(await screen.findByText('1:01')).toBeInTheDocument()
    expect(document.documentElement).toHaveClass('mpv-video')
    const scrub = screen.getByRole('slider', { name: 'Playback position' })
    vi.spyOn(scrub, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 1000, 22))
    fireEvent.pointerMove(scrub, { clientX: 100 })
    expect(within(scrub).getByText('10:00')).toBeInTheDocument()
    expect(scrub.querySelector('video')).toBeNull()

    fireEvent.keyDown(window, { key: 'ArrowRight' })
    expect(mpv.seekTo).toHaveBeenLastCalledWith(71_000)
    fireEvent.keyDown(window, { key: 'm' })
    expect(mpv.setMuted).toHaveBeenLastCalledWith(true)
    await waitFor(() => expect(mpv.setSubtitleStream).toHaveBeenCalledWith(-1))
    expect(screen.queryByRole('button', { name: 'Picture in picture' })).toBeNull()
    fireEvent(window, new Event('pagehide'))
    expect(mpv.stop).toHaveBeenCalledTimes(1)
    expect(mpv.setVideoRectangle).toHaveBeenLastCalledWith(-1, 0, 0, 0)
    mpv.stop.mockClear()
    fireEvent.keyDown(window, { key: ' ' })
    expect(mpv.pause).toHaveBeenCalled()
    act(() => mpv.emit('paused'))
    await waitFor(() => expect(reports.at(-1)).toEqual({ positionSeconds: 71, durationSeconds: 6000, stopped: false }))

    fireEvent.click(screen.getByRole('link', { name: 'Back' }))
    await waitFor(() => expect(view.router.state.location.pathname).toBe(`/movies/${DUNE}`))
    expect(mpv.stop).toHaveBeenCalled()
    expect(mpv.setVideoRectangle).toHaveBeenLastCalledWith(-1, 0, 0, 0)
    expect(document.documentElement).not.toHaveClass('mpv-video')
  })

  it('reports a file that fails to play', async () => {
    serveFilm({})
    renderApp(`/watch/movie/${DUNE}`, { role: 'user' })
    const video = await screen.findByLabelText('Dune: Part Two', { selector: 'video' })
    Object.defineProperty(video, 'error', { configurable: true, value: { code: 4, message: '' } })
    fireEvent(video, new Event('error'))
    expect(await screen.findByRole('alert')).toBeInTheDocument()
  })
})

describe('web player for series', () => {
  it('shows Skip intro during the opening when there are markers [spec: playback/skip-intro]', async () => {
    serveSeason({ playback: { intro: { start: 30, end: 90 }, tracked: true } })
    renderApp(`/watch/tv/${SEVERANCE}/1/3`, { role: 'user' })

    const video = (await screen.findByLabelText('Severance · Season 1 · Episode 3 · In Perpetuity', {
      selector: 'video',
    })) as HTMLVideoElement
    fireEvent(video, new Event('loadedmetadata'))
    expect(screen.queryByRole('button', { name: /Skip intro/ })).toBeNull()
    video.currentTime = 45
    fireEvent(video, new Event('timeupdate'))
    fireEvent.click(await screen.findByRole('button', { name: /Skip intro/ }))
    expect(video.currentTime).toBe(90)
    video.currentTime = 45
    fireEvent(video, new Event('timeupdate'))
    await screen.findByRole('button', { name: /Skip intro/ })
    fireEvent.keyDown(window, { key: 's' })
    expect(video.currentTime).toBe(90)
  })

  it('has no Skip intro without markers, and lists the season to jump between episodes', async () => {
    serveSeason({})
    const view = renderApp(`/watch/tv/${SEVERANCE}/1/3`, { role: 'user' })
    const video = (await screen.findByLabelText(/^Severance/, { selector: 'video' })) as HTMLVideoElement
    video.currentTime = 45
    fireEvent(video, new Event('timeupdate'))
    expect(screen.queryByRole('button', { name: /Skip intro/ })).toBeNull()

    fireEvent.click(screen.getByRole('button', { name: 'Episodes' }))
    const list = screen.getByRole('navigation', { name: 'Episodes' })
    expect(within(list).getByText('Episode 3 · In Perpetuity')).toHaveAttribute('aria-current', 'true')
    expect(within(list).queryByRole('link', { name: /Episode 5/ })).toBeNull()
    fireEvent.click(within(list).getByRole('link', { name: 'Episode 4 · The You You Are' }))
    await waitFor(() => expect(view.router.state.location.pathname).toBe(`/watch/tv/${SEVERANCE}/1/4`))
  })

  it('offers the next episode at the credits; Watch credits cancels it, Play now plays it [spec: playback/next-episode]', async () => {
    serveSeason({ playback: { credits: { start: 2900, end: 3000 }, tracked: true } })
    media.duration = 3000
    const view = renderApp(`/watch/tv/${SEVERANCE}/1/3`, { role: 'user' })

    const video = (await screen.findByLabelText(/^Severance/, { selector: 'video' })) as HTMLVideoElement
    fireEvent(video, new Event('loadedmetadata'))
    video.currentTime = 2950
    fireEvent(video, new Event('timeupdate'))
    const card = await screen.findByRole('region', { name: 'Next episode' })
    expect(card).toHaveTextContent('Next episode · plays in 8 s')
    expect(card).toHaveTextContent('Episode 4 · The You You Are')
    fireEvent.click(within(card).getByRole('button', { name: 'Watch credits' }))
    expect(screen.queryByRole('region', { name: 'Next episode' })).toBeNull()
    fireEvent(video, new Event('ended'))
    expect(view.router.state.location.pathname).toBe(`/watch/tv/${SEVERANCE}/1/3`)

    fireEvent.click(screen.getByRole('button', { name: 'Next episode' }))
    await waitFor(() => expect(view.router.state.location.pathname).toBe(`/watch/tv/${SEVERANCE}/1/4`))
  })

  it('plays the next episode when the countdown runs out [spec: playback/next-episode]', async () => {
    serveSeason({})
    media.duration = 3000
    const view = renderApp(`/watch/tv/${SEVERANCE}/1/3`, { role: 'user' })
    const video = (await screen.findByLabelText(/^Severance/, { selector: 'video' })) as HTMLVideoElement
    fireEvent(video, new Event('loadedmetadata'))

    vi.useFakeTimers({ shouldAdvanceTime: true })
    video.currentTime = 2975
    fireEvent(video, new Event('timeupdate'))
    expect(await screen.findByRole('region', { name: 'Next episode' })).toBeInTheDocument()
    await act(async () => {
      await vi.advanceTimersByTimeAsync(8_500)
    })
    await waitFor(() => expect(view.router.state.location.pathname).toBe(`/watch/tv/${SEVERANCE}/1/4`))
  })

  it('goes on to the next season after its last episode, and plays it when this one ends', async () => {
    serveSeason({ lastEpisode: true })
    const view = renderApp(`/watch/tv/${SEVERANCE}/1/5`, { role: 'user' })
    const video = (await screen.findByLabelText(/^Severance/, { selector: 'video' })) as HTMLVideoElement
    fireEvent(video, new Event('loadedmetadata'))
    await waitFor(() => expect(screen.getByRole('button', { name: 'Next episode' })).toBeInTheDocument())
    fireEvent(video, new Event('ended'))
    await waitFor(() => expect(view.router.state.location.pathname).toBe(`/watch/tv/${SEVERANCE}/2/1`))
  })

  it('says when an episode is not in the library', async () => {
    serveSeason({})
    renderApp(`/watch/tv/${SEVERANCE}/1/9`, { role: 'user' })
    expect(await screen.findByText('This cannot play on the web yet')).toBeInTheDocument()
    expect(screen.getByRole('link', { name: 'Back to the season' })).toHaveAttribute('href', `/series/${SEVERANCE}?s=1`)
  })
})
describe('web player settings and devices', () => {
  const openFilm = async (subtitles: ExternalSubtitle[] = []) => {
    serveFilm({ subtitles })
    const view = renderApp(`/watch/movie/${DUNE}`, { role: 'user' })
    const video = (await screen.findByLabelText('Dune: Part Two', { selector: 'video' })) as HTMLVideoElement
    await act(() => video.play())
    return { view, video }
  }

  it('plays slower or faster from the settings and with > and < [spec: playback/speed]', async () => {
    const { video } = await openFilm()
    const settings = await screen.findByRole('button', { name: 'Playback settings' })
    fireEvent.click(settings)
    fireEvent.click(within(screen.getByRole('region', { name: 'Speed' })).getByRole('menuitemradio', { name: '1.5×' }))
    await waitFor(() => expect(video.playbackRate).toBe(1.5))
    await waitFor(() => expect(settings).toHaveTextContent('1.5×'))
    fireEvent.keyDown(window, { key: '>' })
    await waitFor(() => expect(video.playbackRate).toBe(1.75))
    fireEvent.keyDown(window, { key: '<' })
    fireEvent.keyDown(window, { key: '<' })
    await waitFor(() => expect(video.playbackRate).toBe(1.25))
  })

  it('jumps to a tenth of the title with the digit keys [spec: playback/keyboard]', async () => {
    const { video } = await openFilm()
    await screen.findByRole('button', { name: 'Playback settings' })
    fireEvent.keyDown(window, { key: '4' })
    expect(video.currentTime).toBe(2400)
    fireEvent.keyDown(window, { key: '0' })
    expect(video.currentTime).toBe(0)
  })

  it('starts the next title with the volume, speed, subtitle size and subtitle choice of the last [spec: playback/remember-preferences]', async () => {
    const first = await openFilm([subtitle('sub-zh', 'zh', '简体中文', true)])
    await screen.findByRole('button', { name: 'Playback settings' })
    for (let step = 0; step < 3; step++) fireEvent.keyDown(window, { key: 'ArrowDown' })
    fireEvent.keyDown(window, { key: 'm' })
    fireEvent.keyDown(window, { key: '>' })
    fireEvent.click(screen.getByRole('button', { name: 'Playback settings' }))
    fireEvent.click(
      within(screen.getByRole('region', { name: 'Subtitle size' })).getByRole('menuitemradio', { name: 'Large' }),
    )
    const tracksButton = screen.getByRole('button', { name: 'Audio and subtitles' })
    await waitFor(() => expect(tracksButton).toHaveTextContent('简体中文'))
    fireEvent.keyDown(window, { key: 'c' })
    await waitFor(() => expect(tracksButton).toHaveTextContent('Off'))
    await waitFor(() => expect(first.video.playbackRate).toBe(1.25))
    first.view.unmount()

    const second = await openFilm([subtitle('sub-zh-2', 'zh', '简体中文', true)])
    await waitFor(() => expect(second.video.volume).toBeCloseTo(0.7))
    expect(second.video.muted).toBe(true)
    await waitFor(() => expect(second.video.playbackRate).toBe(1.25))
    const secondTracks = screen.getByRole('button', { name: 'Audio and subtitles' })
    fireEvent.click(secondTracks)
    const list = screen.getByRole('region', { name: 'Subtitles' })
    expect(within(list).getByRole('menuitemradio', { name: 'Off' })).toHaveAttribute('aria-checked', 'true')
    fireEvent.click(within(list).getByRole('menuitemradio', { name: /简体中文/ }))
    await waitFor(() => expect(secondTracks).toHaveTextContent('简体中文'))
    second.view.unmount()

    await openFilm([subtitle('sub-en', 'en', 'English', true), subtitle('sub-zh-3', 'zh', '简体中文 (2)')])
    await waitFor(() =>
      expect(screen.getByRole('button', { name: 'Audio and subtitles' })).toHaveTextContent('简体中文 (2)'),
    )
    fireEvent.click(screen.getByRole('button', { name: 'Playback settings' }))
    expect(
      within(screen.getByRole('region', { name: 'Subtitle size' })).getByRole('menuitemradio', { name: 'Large' }),
    ).toHaveAttribute('aria-checked', 'true')
  })

  it('draws subtitles at the chosen size, and lets the browser draw them where the page is not shown [spec: playback/subtitle-style]', async () => {
    subtitleCues.set('/api/subtitles/sub-zh/vtt', [{ id: '1', startTime: 0, endTime: 600, text: '<i>你好</i>，世界' }])
    const { video } = await openFilm([subtitle('sub-zh', 'zh', '简体中文', true)])
    video.currentTime = 5
    fireEvent(video, new Event('timeupdate'))
    const line = await screen.findByText('你好，世界')
    expect(line.className).toContain('text-[clamp(18px')
    expect(video.className).toContain('[&::cue]:text-transparent')

    fireEvent.click(screen.getByRole('button', { name: 'Playback settings' }))
    fireEvent.click(
      within(screen.getByRole('region', { name: 'Subtitle size' })).getByRole('menuitemradio', { name: 'Large' }),
    )
    expect(screen.getByText('你好，世界').className).toContain('text-[clamp(22px')

    fireEvent(video, new Event('webkitbeginfullscreen'))
    await waitFor(() => expect(video.className).not.toContain('[&::cue]:text-transparent'))
    fireEvent(video, new Event('webkitendfullscreen'))
    await waitFor(() => expect(video.className).toContain('[&::cue]:text-transparent'))
  })

  it('answers taps the way phone players do [spec: playback/touch]', async () => {
    const { video } = await openFilm()
    const surface = screen.getByRole('group', { name: /player/i })
    vi.spyOn(surface, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 1000, 600))
    const tap = (x: number, pointerType: string, target: Element = video) => {
      fireEvent.pointerDown(target, { button: 0, isPrimary: true, pointerType, clientX: x, pointerId: 1 })
      fireEvent.pointerUp(target, { button: 0, isPrimary: true, pointerType, clientX: x, pointerId: 1 })
    }
    await waitFor(() => expect(surface).not.toHaveClass('cursor-none'))
    tap(500, 'touch')
    await waitFor(() => expect(surface).toHaveClass('cursor-none'))
    expect(video.paused).toBe(false)
    tap(500, 'touch')
    await waitFor(() => expect(surface).not.toHaveClass('cursor-none'))

    video.currentTime = 100
    fireEvent(video, new Event('timeupdate'))
    await screen.findByText('1:40')
    tap(900, 'touch')
    tap(900, 'touch')
    await waitFor(() => expect(video.currentTime).toBe(110))
    expect(document.querySelector('[data-direction="forward"]')).not.toBeNull()
    tap(100, 'touch')
    tap(100, 'touch')
    await waitFor(() => expect(video.currentTime).toBe(100))

    const bar = screen.getByRole('button', { name: 'Playback settings' }).closest('[data-interactive]') as Element
    vi.useFakeTimers()
    try {
      tap(900, 'touch', bar)
      tap(900, 'touch', bar)
      tap(500, 'mouse', bar)
      await vi.advanceTimersByTimeAsync(250)
    } finally {
      vi.useRealTimers()
    }
    expect(video.currentTime).toBe(100)
    expect(video.paused).toBe(false)

    tap(500, 'mouse')
    await waitFor(() => expect(video.paused).toBe(true))
  })

  it('seeks by where the member sees the sides while the page turns the player [spec: playback/phone-sideways]', async () => {
    vi.spyOn(window, 'matchMedia').mockImplementation(
      (query: string) =>
        ({
          matches: query.includes('pointer: coarse') || query === '(orientation: portrait)',
          media: query,
          addEventListener: () => {},
          removeEventListener: () => {},
        }) as unknown as MediaQueryList,
    )
    const { video } = await openFilm()
    const surface = screen.getByRole('group', { name: /player/i })
    vi.spyOn(surface, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 400, 800))
    const doubleTap = (y: number) => {
      for (let tap = 0; tap < 2; tap++) {
        const at = { button: 0, isPrimary: true, pointerType: 'touch', clientX: 200, clientY: y, pointerId: 1 }
        fireEvent.pointerDown(video, at)
        fireEvent.pointerUp(video, at)
      }
    }
    video.currentTime = 100
    fireEvent(video, new Event('timeupdate'))
    await screen.findByText('1:40')
    doubleTap(700)
    await waitFor(() => expect(video.currentTime).toBe(110))
    doubleTap(100)
    await waitFor(() => expect(video.currentTime).toBe(100))
  })

  it('offers a device the browser can send video to [spec: playback/remote-playback]', async () => {
    const prompt = vi.fn(() => Promise.resolve())
    Object.defineProperty(HTMLMediaElement.prototype, 'remote', {
      configurable: true,
      get: () =>
        Object.assign(new EventTarget(), {
          state: 'disconnected',
          watchAvailability: (callback: (available: boolean) => void) => {
            callback(true)
            return Promise.resolve(1)
          },
          cancelWatchAvailability: () => Promise.resolve(),
          prompt,
        }),
    })
    try {
      await openFilm()
      fireEvent.click(await screen.findByRole('button', { name: 'Play on another device' }))
      await waitFor(() => expect(prompt).toHaveBeenCalled())
    } finally {
      delete (HTMLMediaElement.prototype as { remote?: unknown }).remote
    }
  })

  it('retries a stream that failed, from where it stopped [spec: playback/retry]', async () => {
    const { video } = await openFilm()
    video.currentTime = 1200
    fireEvent(video, new Event('timeupdate'))
    await waitFor(() => expect(screen.getByText('20:00')).toBeInTheDocument())
    const load = vi.spyOn(video, 'load').mockImplementation(() => undefined)
    Object.defineProperty(video, 'error', { configurable: true, value: { code: 2, message: 'network' } })
    fireEvent(video, new Event('error'))
    const alert = await screen.findByRole('alert')
    expect(screen.queryByRole('button', { name: 'Back 10 seconds' })).toBeNull()
    Object.defineProperty(video, 'error', { configurable: true, value: null })
    video.currentTime = 0
    fireEvent.click(within(alert).getByRole('button', { name: 'Retry' }))
    expect(load).toHaveBeenCalled()
    await waitFor(() => expect(screen.queryByRole('alert')).toBeNull())
    await waitFor(() => expect(video.currentTime).toBe(1200))
  })

  it('plays a stream its storage offers only as HLS with hls.js [spec: playback/hls]', async () => {
    const probes: string[] = []
    server.use(
      http.head('/api/media-files/:fileId/stream', ({ request }) => {
        probes.push(new URL(request.url).pathname)
        return new HttpResponse(null, { headers: { 'Content-Type': 'application/vnd.apple.mpegurl' } })
      }),
    )
    const { video } = await openFilm()
    expect(probes).toEqual([])
    Object.defineProperty(video, 'error', { configurable: true, value: { code: 4, message: 'unsupported' } })
    fireEvent(video, new Event('error'))
    await waitFor(() => expect(screen.getByLabelText('Dune: Part Two', { selector: 'video' })).not.toBe(video))
    expect(probes).toEqual([new URL(video.src).pathname])
    expect(screen.queryByRole('alert')).toBeNull()
  })

  it('says why a UC account cannot play outside UC, and offers Retry [spec: playback/uc-refused]', async () => {
    const probes: string[] = []
    server.use(
      http.head('/api/media-files/:fileId/stream', () => {
        probes.push('HEAD')
        return new HttpResponse(null, { status: 409 })
      }),
      http.get('/api/media-files/:fileId/stream', () => {
        probes.push('GET')
        return HttpResponse.json(
          {
            type: 'https://app.test/problems/uc-playback-refused',
            detail: 'The UC account cannot play this file outside UC',
          },
          { status: 409, headers: { 'Content-Type': 'application/problem+json' } },
        )
      }),
    )
    const { video } = await openFilm()
    Object.defineProperty(video, 'error', { configurable: true, value: { code: 4, message: 'unsupported' } })
    fireEvent(video, new Event('error'))
    const alert = await screen.findByRole('alert')
    expect(alert).toHaveTextContent(
      "This UC account can't play this file outside UC. UC may still be preparing a version that can: try again in a few minutes.",
    )
    expect(alert).not.toHaveTextContent('Playback stopped. Try again in a moment.')
    expect(within(alert).getByRole('button', { name: 'Retry' })).toBeInTheDocument()
    expect(probes).toEqual(['HEAD', 'GET'])
  })

  it('retries after the UC refusal and plays HLS once the storage offers it [spec: playback/uc-refused]', async () => {
    let hls = false
    server.use(
      http.head('/api/media-files/:fileId/stream', () =>
        hls
          ? new HttpResponse(null, { headers: { 'Content-Type': 'application/vnd.apple.mpegurl' } })
          : new HttpResponse(null, { status: 409 }),
      ),
      http.get('/api/media-files/:fileId/stream', () =>
        HttpResponse.json(
          {
            type: 'https://app.test/problems/uc-playback-refused',
            detail: 'The UC account cannot play this file outside UC',
          },
          { status: 409, headers: { 'Content-Type': 'application/problem+json' } },
        ),
      ),
    )
    const { video } = await openFilm()
    Object.defineProperty(video, 'error', { configurable: true, value: { code: 4, message: 'unsupported' } })
    fireEvent(video, new Event('error'))
    const alert = await screen.findByRole('alert')
    expect(alert).toHaveTextContent("This UC account can't play this file outside UC.")
    const load = vi.spyOn(video, 'load').mockImplementation(() => undefined)
    Object.defineProperty(video, 'error', { configurable: true, value: null })
    fireEvent.click(within(alert).getByRole('button', { name: 'Retry' }))
    expect(load).toHaveBeenCalled()
    await waitFor(() => expect(screen.queryByRole('alert')).toBeNull())
    hls = true
    Object.defineProperty(video, 'error', { configurable: true, value: { code: 4, message: 'unsupported' } })
    fireEvent(video, new Event('error'))
    await waitFor(() => expect(screen.getByLabelText('Dune: Part Two', { selector: 'video' })).not.toBe(video))
    expect(screen.queryByRole('alert')).toBeNull()
  })

  it('cancels a film that starts playing between the HEAD and the GET [spec: playback/uc-refused]', async () => {
    let cancelled = false
    server.use(http.head('/api/media-files/:fileId/stream', () => new HttpResponse(null, { status: 409 })))
    const fetchStream = globalThis.fetch
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const raw = input instanceof Request ? input.url : input instanceof URL ? input.href : String(input)
      const url = new URL(raw, 'https://app.test')
      const method = init?.method ?? (input instanceof Request ? input.method : 'GET')
      if (method === 'GET' && url.pathname.endsWith('/stream')) {
        const body = new ReadableStream<Uint8Array>({
          pull() {},
          cancel() {
            cancelled = true
          },
        })
        return new Response(body, { status: 200, headers: { 'Content-Type': 'video/mp4' } })
      }
      return fetchStream(input, init)
    })
    const { video } = await openFilm()
    Object.defineProperty(video, 'error', { configurable: true, value: { code: 4, message: 'unsupported' } })
    fireEvent(video, new Event('error'))
    const alert = await screen.findByRole('alert')
    expect(alert).toHaveTextContent('Playback stopped. Try again in a moment.')
    expect(within(alert).getByRole('button', { name: 'Retry' })).toBeInTheDocument()
    await waitFor(() => expect(cancelled).toBe(true))
  })

  it.each([
    ['another problem type', 409, true],
    ['a server error', 502, false],
  ])('shows the generic playback failure on a %s [spec: playback/uc-refused]', async (_case, status, problem) => {
    const gets: string[] = []
    server.use(
      http.head('/api/media-files/:fileId/stream', () => new HttpResponse(null, { status })),
      http.get('/api/media-files/:fileId/stream', () => {
        gets.push('GET')
        return HttpResponse.json(
          { type: 'https://app.test/problems/other', detail: 'Not this one' },
          { status: 409, headers: { 'Content-Type': 'application/problem+json' } },
        )
      }),
    )
    const { video } = await openFilm()
    Object.defineProperty(video, 'error', { configurable: true, value: { code: 4, message: 'unsupported' } })
    fireEvent(video, new Event('error'))
    const alert = await screen.findByRole('alert')
    expect(alert).toHaveTextContent('Playback stopped. Try again in a moment.')
    expect(alert).not.toHaveTextContent("This UC account can't play this file outside UC.")
    expect(gets).toEqual(problem ? ['GET'] : [])
  })
})

describe('system media controls', () => {
  it('show the episode and steer it [spec: playback/media-session]', async () => {
    const handlers = new Map<string, (details: { seekOffset?: number; seekTime?: number }) => void>()
    const session = {
      metadata: null as unknown,
      playbackState: 'none',
      setActionHandler: (action: string, handler: ((details: object) => void) | null) => {
        if (handler) handlers.set(action, handler)
        else handlers.delete(action)
      },
      setPositionState: vi.fn(),
    }
    Object.defineProperty(navigator, 'mediaSession', { configurable: true, value: session })
    vi.stubGlobal(
      'MediaMetadata',
      class {
        constructor(readonly init: { title: string; artist: string }) {}
      },
    )
    try {
      serveSeason({})
      media.duration = 3000
      const view = renderApp(`/watch/tv/${SEVERANCE}/1/3`, { role: 'user' })
      const video = (await screen.findByLabelText(/^Severance/, { selector: 'video' })) as HTMLVideoElement
      await act(() => video.play())
      await waitFor(() =>
        expect((session.metadata as { init: object } | null)?.init).toMatchObject({
          title: 'Season 1 · Episode 3 · In Perpetuity',
          artist: 'Severance',
        }),
      )
      await waitFor(() => expect(session.playbackState).toBe('playing'))
      expect(session.setPositionState).toHaveBeenCalledWith(expect.objectContaining({ duration: 3000 }))

      act(() => handlers.get('pause')?.({}))
      expect(video.paused).toBe(true)
      act(() => handlers.get('seekforward')?.({}))
      expect(video.currentTime).toBe(10)
      act(() => handlers.get('seekto')?.({ seekTime: 600 }))
      expect(video.currentTime).toBe(600)
      await waitFor(() => expect(handlers.has('nexttrack')).toBe(true))
      act(() => handlers.get('nexttrack')?.({}))
      await waitFor(() => expect(view.router.state.location.pathname).toBe(`/watch/tv/${SEVERANCE}/1/4`))
    } finally {
      delete (navigator as { mediaSession?: unknown }).mediaSession
      vi.unstubAllGlobals()
    }
  })
})

const mp4: MediaFileTech = {
  container: 'mp4',
  videoCodec: 'h264',
  audioCodec: 'aac',
  audioChannels: '5.1',
  hdr: null,
  bitDepth: null,
}

function fakeJellyfinDesktop() {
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
  onTestFinished(() => {
    delete desktop.NativeShell
    delete desktop.apiPromise
  })
  return {
    ...player,
    emit: (name: string, ...args: unknown[]) => {
      for (const listener of listeners.get(name) ?? []) listener(...args)
    },
  }
}

function browserPlaysMp4() {
  vi.spyOn(HTMLMediaElement.prototype, 'canPlayType').mockImplementation((type) =>
    type === 'video/mp4; codecs="avc1.640028, mp4a.40.2"' ? 'probably' : '',
  )
}

function playbackState(overrides: Partial<PlaybackState> = {}): PlaybackState {
  return {
    positionSeconds: 0,
    durationSeconds: null,
    played: false,
    tracked: false,
    intro: null,
    credits: null,
    ...overrides,
  }
}

function subtitle(id: string, language: string, label: string, isDefault = false): ExternalSubtitle {
  return { id, language, label, format: 'srt', isDefault, isForced: false, links: { vtt: `/api/subtitles/${id}/vtt` } }
}

function version(id: string, tech: MediaFileTech, episodeNumber: number | null = null): MediaVersion {
  const stream = `/api/media-files/${id}/stream`
  return {
    id,
    fileName: `${id}.${tech.container}`,
    sizeBytes: 1_000,
    quality: { resolution: '1080p', source: 'webdl' },
    tech,
    seasonNumber: episodeNumber === null ? null : 1,
    episodeNumber,
    locations: [{ fileId: id, storageId: 's-1', storageName: 'Google Drive', links: { stream } }],
    links: { stream },
  }
}

function serveFilm(options: {
  subtitles?: ExternalSubtitle[]
  embeddedTracks?: EmbeddedTrack[]
  playback?: Partial<PlaybackState>
  downloading?: boolean
  tech?: MediaFileTech
  logoUrl?: string | null
}): PlaybackReport[] {
  browserPlaysMp4()
  const reports: PlaybackReport[] = []
  const film: MediaDetails = {
    id: DUNE,
    kind: 'movie',
    title: 'Dune: Part Two',
    originalTitle: 'Dune: Part Two',
    overview: '',
    posterUrl: null,
    backdropUrl: '/art/dune-backdrop.jpg',
    releaseYear: '2024',
    rating: 8.2,
    genres: [],
    aliases: [],
    englishTitle: 'Dune: Part Two',
    tagline: null,
    status: null,
    homepage: null,
    runtime: null,
    language: 'en',
    country: null,
    director: null,
    directorId: null,
    writers: [],
    cast: [],
    watch: null,
    videos: [],
    images: [],
    logoUrl: options.logoUrl ?? null,
    collection: null,
    directorFilms: [],
    recommendations: [],
    similar: [],
    seasons: [],
    releaseInfo: null,
    ids: { tmdb: String(DUNE), imdb: null, tvdb: null },
  }
  server.use(
    http.get(`/api/catalog/movies/${DUNE}`, () => HttpResponse.json(film)),
    http.get('/api/availability', () =>
      HttpResponse.json({
        items: [
          options.downloading
            ? {
                ...noAvailability(`tmdb:movie:${DUNE}`),
                state: 'downloading',
                downloads: [
                  {
                    id: 'dl-1',
                    status: 'running',
                    stage: 'downloading',
                    downloadedBytes: 1,
                    totalBytes: 2,
                    progress: 0.62,
                    playable: true,
                    links: { files: '/api/downloads/dl-1/files' },
                  },
                ],
              }
            : {
                ...noAvailability(`tmdb:movie:${DUNE}`),
                state: 'available',
                versions: [version('f-1080', options.tech ?? mp4)],
              },
        ],
      }),
    ),
    http.get('/api/downloads/dl-1/files', () =>
      HttpResponse.json({
        items: [
          { fileIdx: 0, path: 'Dune.mkv', sizeBytes: 9_000, links: { stream: '/api/downloads/dl-1/files/0/stream' } },
        ],
      }),
    ),
    http.get('/api/movie-playback-states/:tmdbId', () => HttpResponse.json(playbackState(options.playback))),
    http.put('/api/movie-playback-states/:tmdbId', async ({ request }) => {
      reports.push((await request.json()) as PlaybackReport)
      return HttpResponse.json({ tracked: true, played: false })
    }),
    http.get('/api/media-files/:fileId/subtitles', () => HttpResponse.json({ items: options.subtitles ?? [] })),
    http.get('/api/media-files/:fileId/embedded-tracks', () =>
      HttpResponse.json({ items: options.embeddedTracks ?? [] }),
    ),
    http.get('/api/subtitles/:id/vtt', () => new HttpResponse('WEBVTT\n', { headers: { 'Content-Type': 'text/vtt' } })),
    http.get('/api/account/player-preferences', () => HttpResponse.json({ defaultPlayer: 'web' })),
    http.post('/api/media-files/:fileId/play-addresses', () =>
      HttpResponse.json(
        { url: 'https://app.test/api/play-addresses/t/Dune.mkv', expiresAt: '2026-12-02T12:00:00Z' },
        { status: 201 },
      ),
    ),
  )
  return reports
}

function serveSeason(options: {
  playback?: Partial<PlaybackState>
  lastEpisode?: boolean
  embeddedTracks?: EmbeddedTrack[]
}) {
  browserPlaysMp4()
  const inLibrary = options.lastEpisode ? [5] : [3, 4]
  const season = (seasonNumber: number, numbers: number[]): SeasonAvailability => ({
    mediaKey: `tmdb:tv:${SEVERANCE}`,
    seasonNumber,
    state: 'available',
    episodes: numbers.map((episodeNumber) => ({
      episodeNumber,
      state: 'available',
      versions: [version(`s${seasonNumber}e${episodeNumber}`, mp4, episodeNumber)],
      download: null,
    })),
    otherEpisodes: 'none',
    unplacedFiles: [],
    downloads: [],
    request: null,
  })
  const details = (seasonNumber: number): MediaSeasonDetails =>
    ({
      seriesId: SEVERANCE,
      seasonNumber,
      title: `Season ${seasonNumber}`,
      episodes: [
        [3, 'In Perpetuity'],
        [4, 'The You You Are'],
        [5, 'The Grim Barbarity of Optics and Design'],
      ].map(([episodeNumber, title]) => ({
        id: Number(episodeNumber),
        episodeNumber: Number(episodeNumber),
        title: String(title),
        overview: '',
        stillUrl: `https://image.tmdb.org/t/p/w300/e${episodeNumber}.jpg`,
        airDate: null,
        runtime: null,
        rating: null,
      })),
    }) as unknown as MediaSeasonDetails
  server.use(
    http.get(`/api/catalog/series/${SEVERANCE}`, () =>
      HttpResponse.json({ id: SEVERANCE, kind: 'tv', title: 'Severance', backdropUrl: null }),
    ),
    http.get(`/api/catalog/series/${SEVERANCE}/seasons/:seasonNumber`, ({ params }) =>
      HttpResponse.json(details(Number(params.seasonNumber))),
    ),
    http.get(`/api/availability/series/${SEVERANCE}/seasons/:seasonNumber`, ({ params }) =>
      HttpResponse.json(Number(params.seasonNumber) === 1 ? season(1, inLibrary) : season(2, [1])),
    ),
    http.get('/api/series-playback-states/:tmdbId/seasons/:season/episodes/:episode', () =>
      HttpResponse.json(playbackState(options.playback)),
    ),
    http.put('/api/series-playback-states/:tmdbId/seasons/:season/episodes/:episode', () =>
      HttpResponse.json({ tracked: true, played: false }),
    ),
    http.get('/api/media-files/:fileId/subtitles', () => HttpResponse.json({ items: [] })),
    http.get('/api/media-files/:fileId/embedded-tracks', () =>
      HttpResponse.json({ items: options.embeddedTracks ?? [] }),
    ),
  )
}

describe('embedded tracks in the web player', () => {
  const desktopTech: MediaFileTech = { ...mp4, container: 'mkv', videoCodec: 'hevc' }
  const audioTrack = (index: number, language: string, title: string | null, isDefault = false): EmbeddedTrack => ({
    kind: 'audio',
    index,
    language,
    title,
    isDefault,
    isForced: false,
  })
  const subtitleTrack = (index: number, language: string, title: string | null, isForced = false): EmbeddedTrack => ({
    kind: 'subtitle',
    index,
    language,
    title,
    isDefault: false,
    isForced,
  })
  const openPanel = async () => {
    const video = (await screen.findByLabelText('Dune: Part Two', { selector: 'video' })) as HTMLVideoElement
    fireEvent.click(await screen.findByRole('button', { name: 'Audio and subtitles' }))
    return video
  }

  it('switches embedded audio and subtitle tracks in Jellyfin Desktop [spec: playback/embedded-tracks]', async () => {
    serveFilm({
      tech: desktopTech,
      subtitles: [subtitle('sub-zh', 'zh', '简体中文', true)],
      embeddedTracks: [
        audioTrack(1, 'jpn', 'Original', true),
        audioTrack(2, 'eng', 'Commentary'),
        subtitleTrack(1, 'eng', 'SDH'),
        subtitleTrack(2, 'zh-Hans', null),
      ],
    })
    const mpv = fakeJellyfinDesktop()
    renderApp(`/watch/movie/${DUNE}`, { role: 'user' })
    const video = await openPanel()
    const audio = screen.getByRole('region', { name: 'Audio' })
    await waitFor(() =>
      expect(within(audio).getByRole('menuitemradio', { name: /Japanese · Original/ })).toHaveAttribute(
        'aria-checked',
        'true',
      ),
    )
    expect(within(audio).getByRole('menuitemradio', { name: /English · Commentary/ })).toHaveAttribute(
      'aria-checked',
      'false',
    )
    const subtitles = screen.getByRole('region', { name: 'Subtitles' })
    await waitFor(() =>
      expect(within(subtitles).getByRole('menuitemradio', { name: /简体中文/ })).toHaveAttribute(
        'aria-checked',
        'true',
      ),
    )
    expect(within(subtitles).getByRole('menuitemradio', { name: /English · SDH/ })).toBeInTheDocument()
    expect(within(subtitles).getByRole('menuitemradio', { name: /Simplified Chinese/ })).toBeInTheDocument()

    fireEvent.click(within(audio).getByRole('menuitemradio', { name: /English · Commentary/ }))
    await waitFor(() => expect(mpv.setAudioStream).toHaveBeenCalledWith(2))
    await waitFor(() =>
      expect(within(audio).getByRole('menuitemradio', { name: /English · Commentary/ })).toHaveAttribute(
        'aria-checked',
        'true',
      ),
    )

    const control = screen.getByRole('button', { name: 'Audio and subtitles' })
    const trackList = video.textTracks as unknown as FakeTextTrackList
    fireEvent.click(within(subtitles).getByRole('menuitemradio', { name: /English · SDH/ }))
    await waitFor(() => expect(mpv.setSubtitleStream).toHaveBeenLastCalledWith(1))
    await waitFor(() => expect(control).toHaveTextContent('English · SDH'))
    await waitFor(() => expect(trackList.getTrackById('subtitle-sub-zh')?.mode).toBe('disabled'))

    fireEvent.click(within(subtitles).getByRole('menuitemradio', { name: /简体中文/ }))
    await waitFor(() => expect(mpv.setSubtitleStream).toHaveBeenLastCalledWith(-1))
    await waitFor(() => expect(trackList.getTrackById('subtitle-sub-zh')?.mode).toBe('showing'))

    fireEvent.click(within(subtitles).getByRole('menuitemradio', { name: 'Off' }))
    await waitFor(() => expect(control).toHaveTextContent('Off'))
    await waitFor(() => expect(mpv.setSubtitleStream).toHaveBeenLastCalledWith(-1))

    fireEvent.keyDown(window, { key: 'c' })
    await waitFor(() => expect(control).toHaveTextContent('简体中文'))
    fireEvent.keyDown(window, { key: 'c' })
    await waitFor(() => expect(control).toHaveTextContent('English · SDH'))
    fireEvent.keyDown(window, { key: 'c' })
    await waitFor(() => expect(control).toHaveTextContent('Simplified Chinese'))
    fireEvent.keyDown(window, { key: 'c' })
    await waitFor(() => expect(control).toHaveTextContent('Off'))
  })

  it('starts on the default embedded audio track and keeps a manual pick across a refetch [spec: playback/embedded-tracks]', async () => {
    serveFilm({
      tech: desktopTech,
      embeddedTracks: [audioTrack(1, 'jpn', 'Original'), audioTrack(2, 'eng', 'Main', true)],
    })
    const mpv = fakeJellyfinDesktop()
    const view = renderApp(`/watch/movie/${DUNE}`, { role: 'user' })
    await openPanel()
    await waitFor(() => expect(mpv.setAudioStream).toHaveBeenCalledWith(2))
    const audio = screen.getByRole('region', { name: 'Audio' })
    await waitFor(() =>
      expect(within(audio).getByRole('menuitemradio', { name: /English · Main/ })).toHaveAttribute(
        'aria-checked',
        'true',
      ),
    )
    fireEvent.click(within(audio).getByRole('menuitemradio', { name: /Japanese · Original/ }))
    await waitFor(() => expect(mpv.setAudioStream).toHaveBeenLastCalledWith(1))
    await act(() => view.queryClient.refetchQueries({ queryKey: ['playback', 'embedded-tracks'] }))
    expect(mpv.setAudioStream).toHaveBeenLastCalledWith(1)
    expect(within(audio).getByRole('menuitemradio', { name: /Japanese · Original/ })).toHaveAttribute(
      'aria-checked',
      'true',
    )
  })

  it('picks embedded subtitles in the remembered language in Jellyfin Desktop [spec: playback/embedded-tracks]', async () => {
    serveFilm({
      tech: desktopTech,
      embeddedTracks: [subtitleTrack(1, 'eng', 'Full')],
    })
    fakeJellyfinDesktop()
    const first = renderApp(`/watch/movie/${DUNE}`, { role: 'user' })
    await openPanel()
    const firstSubtitles = screen.getByRole('region', { name: 'Subtitles' })
    fireEvent.click(await within(firstSubtitles).findByRole('menuitemradio', { name: /English · Full/ }))
    await waitFor(() => expect(window.localStorage.getItem('player')).toContain('"subtitleLanguage":"eng"'))
    first.unmount()

    serveFilm({
      tech: desktopTech,
      embeddedTracks: [subtitleTrack(1, 'eng', 'Forced', true), subtitleTrack(2, 'eng', 'Full')],
    })
    const secondMpv = fakeJellyfinDesktop()
    const second = renderApp(`/watch/movie/${DUNE}`, { role: 'user' })
    await waitFor(() => expect(secondMpv.setSubtitleStream).toHaveBeenCalledWith(2))
    await waitFor(() =>
      expect(screen.getByRole('button', { name: 'Audio and subtitles' })).toHaveTextContent('English · Full'),
    )
    second.unmount()

    serveFilm({
      tech: desktopTech,
      subtitles: [subtitle('sub-en', 'en', 'Stored English', true)],
      embeddedTracks: [subtitleTrack(1, 'eng', 'Full')],
    })
    const thirdMpv = fakeJellyfinDesktop()
    const third = renderApp(`/watch/movie/${DUNE}`, { role: 'user' })
    await waitFor(() => expect(thirdMpv.setSubtitleStream).toHaveBeenLastCalledWith(-1))
    await waitFor(() =>
      expect(screen.getByRole('button', { name: 'Audio and subtitles' })).toHaveTextContent('Stored English'),
    )
    third.unmount()

    window.localStorage.setItem(
      'player',
      JSON.stringify({ version: 1, volume: 1, muted: false, rate: 1, subtitleSize: 'medium', subtitleLanguage: 'off' }),
    )
    serveFilm({
      tech: desktopTech,
      embeddedTracks: [subtitleTrack(1, 'eng', 'Full')],
    })
    const offMpv = fakeJellyfinDesktop()
    const off = renderApp(`/watch/movie/${DUNE}`, { role: 'user' })
    await openPanel()
    const offSubtitles = screen.getByRole('region', { name: 'Subtitles' })
    await within(offSubtitles).findByRole('menuitemradio', { name: /English · Full/ })
    expect(screen.getByRole('button', { name: 'Audio and subtitles' })).toHaveTextContent('Off')
    expect(offMpv.setSubtitleStream).not.toHaveBeenCalledWith(1)
    off.unmount()

    window.localStorage.removeItem('player')
    serveFilm({
      tech: desktopTech,
      embeddedTracks: [subtitleTrack(1, 'eng', 'Full')],
    })
    const noneMpv = fakeJellyfinDesktop()
    renderApp(`/watch/movie/${DUNE}`, { role: 'user' })
    await openPanel()
    const noneSubtitles = screen.getByRole('region', { name: 'Subtitles' })
    await within(noneSubtitles).findByRole('menuitemradio', { name: /English · Full/ })
    expect(screen.getByRole('button', { name: 'Audio and subtitles' })).toHaveTextContent('Off')
    expect(noneMpv.setSubtitleStream).not.toHaveBeenCalledWith(1)
  })

  it('shows embedded tracks as not selectable in a browser that cannot switch them [spec: playback/embedded-tracks]', async () => {
    const tracks = [
      audioTrack(1, 'jpn', 'Original'),
      audioTrack(2, 'eng', 'Commentary'),
      subtitleTrack(1, 'eng', 'SDH'),
    ]
    serveFilm({ embeddedTracks: tracks })
    let requests = 0
    server.use(
      http.get('/api/media-files/:fileId/embedded-tracks', () => {
        requests++
        return HttpResponse.json({ items: tracks })
      }),
    )
    renderApp(`/watch/movie/${DUNE}`, { role: 'user' })
    const video = (await screen.findByLabelText('Dune: Part Two', { selector: 'video' })) as HTMLVideoElement
    await act(() => video.play())
    expect(requests).toBe(0)

    fireEvent.click(screen.getByRole('button', { name: 'Audio and subtitles' }))
    const audio = await screen.findByRole('region', { name: 'Audio' })
    await waitFor(() => expect(requests).toBe(1))
    expect(within(audio).getByRole('menuitemradio', { name: 'Default audio' })).toHaveAttribute('aria-checked', 'true')
    const japanese = await within(audio).findByRole('menuitemradio', { name: /Japanese · Original/ })
    expect(japanese).toBeDisabled()
    expect(within(audio).getByRole('menuitemradio', { name: /English · Commentary/ })).toBeDisabled()
    const subtitles = screen.getByRole('region', { name: 'Subtitles' })
    expect(await within(subtitles).findByRole('menuitemradio', { name: /English · SDH/ })).toBeDisabled()
    expect(
      screen.getByText('This browser cannot switch to the greyed-out tracks. An external player can.'),
    ).toBeInTheDocument()
    const control = screen.getByRole('button', { name: 'Audio and subtitles' })
    fireEvent.keyDown(window, { key: 'c' })
    await waitFor(() => expect(control).toHaveTextContent('Off'))
  })

  it('labels browser audio tracks from the file when their count matches and switches them [spec: playback/embedded-tracks]', async () => {
    const tracks = setFakeAudioTracks([
      { id: 'a1', kind: 'main', label: 'Browser One', language: 'eng', enabled: true },
      { id: 'a2', kind: 'main', label: 'Browser Two', language: 'eng', enabled: false },
    ])
    serveFilm({ embeddedTracks: [audioTrack(1, 'jpn', 'Original'), audioTrack(2, 'eng', 'Commentary')] })
    const first = renderApp(`/watch/movie/${DUNE}`, { role: 'user' })
    const video = (await screen.findByLabelText('Dune: Part Two', { selector: 'video' })) as HTMLVideoElement
    await act(() => video.play())
    fireEvent.click(screen.getByRole('button', { name: 'Audio and subtitles' }))
    const audio = await screen.findByRole('region', { name: 'Audio' })
    await waitFor(() =>
      expect(within(audio).getByRole('menuitemradio', { name: /Japanese · Original/ })).toBeInTheDocument(),
    )
    expect(within(audio).queryByText(/Browser One/)).toBeNull()
    fireEvent.click(within(audio).getByRole('menuitemradio', { name: /English · Commentary/ }))
    await waitFor(() => expect(tracks[1]?.enabled).toBe(true))
    expect(tracks[0]?.enabled).toBe(false)
    expect(screen.queryByText(/This browser cannot switch/)).toBeNull()
    first.unmount()

    setFakeAudioTracks([
      { id: 'a1', label: 'Browser One', language: 'eng', enabled: true },
      { id: 'a2', label: 'Browser Two', language: 'eng', enabled: false },
    ])
    serveFilm({
      embeddedTracks: [
        audioTrack(1, 'jpn', 'Original'),
        audioTrack(2, 'eng', 'Commentary'),
        audioTrack(3, 'fra', 'French'),
        subtitleTrack(1, 'eng', 'SDH'),
      ],
    })
    renderApp(`/watch/movie/${DUNE}`, { role: 'user' })
    const video2 = (await screen.findByLabelText('Dune: Part Two', { selector: 'video' })) as HTMLVideoElement
    await act(() => video2.play())
    fireEvent.click(screen.getByRole('button', { name: 'Audio and subtitles' }))
    const audio2 = await screen.findByRole('region', { name: 'Audio' })
    const browserOne = await within(audio2).findByRole('menuitemradio', { name: /Browser One/ })
    expect(browserOne).toBeInTheDocument()
    expect(browserOne).not.toBeDisabled()
    expect(within(audio2).getByRole('menuitemradio', { name: /Browser Two/ })).not.toBeDisabled()
    const subtitles2 = screen.getByRole('region', { name: 'Subtitles' })
    expect(await within(subtitles2).findByRole('menuitemradio', { name: /English · SDH/ })).toBeDisabled()
    expect(
      screen.getByText('This browser cannot switch to the greyed-out tracks. An external player can.'),
    ).toBeInTheDocument()
  })

  it('shows one embedded audio track as the checked choice, and stays as before when the tracks fail to load [spec: playback/embedded-tracks]', async () => {
    serveFilm({ embeddedTracks: [audioTrack(1, 'und', 'Main', true)] })
    const first = renderApp(`/watch/movie/${DUNE}`, { role: 'user' })
    const video = (await screen.findByLabelText('Dune: Part Two', { selector: 'video' })) as HTMLVideoElement
    await act(() => video.play())
    fireEvent.click(screen.getByRole('button', { name: 'Audio and subtitles' }))
    const audio = await screen.findByRole('region', { name: 'Audio' })
    const row = await within(audio).findByRole('menuitemradio', { name: 'Main' })
    expect(row).toHaveAttribute('aria-checked', 'true')
    expect(row).not.toBeDisabled()
    expect(screen.queryByText(/This browser cannot switch/)).toBeNull()
    first.unmount()

    serveFilm({})
    server.use(http.get('/api/media-files/:fileId/embedded-tracks', () => new HttpResponse(null, { status: 503 })))
    renderApp(`/watch/movie/${DUNE}`, { role: 'user' })
    const video2 = (await screen.findByLabelText('Dune: Part Two', { selector: 'video' })) as HTMLVideoElement
    await act(() => video2.play())
    fireEvent.click(screen.getByRole('button', { name: 'Audio and subtitles' }))
    const audio2 = await screen.findByRole('region', { name: 'Audio' })
    expect(within(audio2).getByRole('menuitemradio', { name: 'Default audio' })).toHaveAttribute('aria-checked', 'true')
    expect(screen.queryByText(/This browser cannot switch/)).toBeNull()
    expect(screen.getByRole('region', { name: 'Subtitles' })).toBeInTheDocument()
  })

  it('labels zh-Hans and zh-Hant subtitles differently [spec: playback/embedded-tracks]', async () => {
    serveFilm({
      embeddedTracks: [subtitleTrack(1, 'zh-Hans', null), subtitleTrack(2, 'zh-Hant', null)],
    })
    renderApp(`/watch/movie/${DUNE}`, { role: 'user' })
    const video = (await screen.findByLabelText('Dune: Part Two', { selector: 'video' })) as HTMLVideoElement
    await act(() => video.play())
    fireEvent.click(screen.getByRole('button', { name: 'Audio and subtitles' }))
    const subtitles = await screen.findByRole('region', { name: 'Subtitles' })
    expect(await within(subtitles).findByRole('menuitemradio', { name: /Simplified Chinese/ })).toBeInTheDocument()
    expect(within(subtitles).getByRole('menuitemradio', { name: /Traditional Chinese/ })).toBeInTheDocument()
  })
})

describe('remembered subtitle languages', () => {
  it('picks a stored subtitle whose three-letter language was remembered [spec: playback/remember-preferences]', async () => {
    window.localStorage.setItem(
      'player',
      JSON.stringify({ version: 1, volume: 1, muted: false, rate: 1, subtitleSize: 'medium', subtitleLanguage: 'chi' }),
    )
    serveFilm({ subtitles: [subtitle('sub-en', 'eng', 'English', true), subtitle('sub-zh', 'chi', '中文')] })
    renderApp(`/watch/movie/${DUNE}`, { role: 'user' })
    const video = (await screen.findByLabelText('Dune: Part Two', { selector: 'video' })) as HTMLVideoElement
    await act(() => video.play())
    await waitFor(() => expect(screen.getByRole('button', { name: 'Audio and subtitles' })).toHaveTextContent('中文'))
  })
})
