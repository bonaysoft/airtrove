import type { CanPlayTypeResult } from '@videojs/media'
import { createTimeRange, HTMLVideoAdapter } from '@videojs/media/dom'
import { type DesktopPlayer, desktopPlayer } from '@/shared/lib/jellyfin-desktop'

const STREAM_DATA = { type: 'video', headers: {}, metadata: {}, media: {} } as const

class MpvError {
  readonly code = 4
  constructor(readonly message: string) {}
}

export class MpvMedia extends HTMLVideoAdapter {
  readonly engine = null
  #player: DesktopPlayer | null = null
  #src = ''
  #paused = true
  #ended = false
  #seeking = false
  #time = 0
  #duration = Number.NaN
  #readyState = 0
  #volume = 1
  #muted = false
  #rate = 1
  #error: MpvError | null = null
  #startAt = 0
  #audioStream = 1
  #subtitleStream = -1
  #disconnect: Array<() => void> = []

  override attach(target: Parameters<HTMLVideoAdapter['attach']>[0]): void {
    super.attach(target)
    target.textTracks?.addEventListener('change', this.#onTextTrackChange)
    window.addEventListener('pagehide', this.#onPageHide)
    void desktopPlayer().then((player) => {
      if (this.target !== target) return
      this.#player = player
      this.#connect(player)
      if (this.#audioStream !== 1) player.setAudioStream(this.#audioStream)
      if (this.#subtitleStream !== -1) player.setSubtitleStream(this.#subtitleStream)
      player.setVideoRectangle(0, 0, 0, 0)
      if (this.#src) this.#load()
    })
  }

  override detach(): void {
    this.target?.textTracks?.removeEventListener('change', this.#onTextTrackChange)
    window.removeEventListener('pagehide', this.#onPageHide)
    for (const disconnect of this.#disconnect) disconnect()
    this.#disconnect = []
    this.#player?.stop()
    this.#player?.setVideoRectangle(-1, 0, 0, 0)
    this.#player = null
    super.detach()
  }

  destroy(): void {
    this.detach()
  }

  override get src(): string {
    return this.#src
  }
  override set src(value: string) {
    this.#src = value
    this.#ended = false
    this.#readyState = 0
    this.#duration = Number.NaN
    this.#error = null
    this.#emit('emptied')
    if (this.#player && value) this.#load()
  }
  override get currentSrc(): string {
    return this.#src
  }
  override load(): void {
    if (this.#player && this.#src) this.#load()
  }
  override canPlayType(): CanPlayTypeResult {
    return 'probably'
  }

  override get paused(): boolean {
    return this.#paused
  }
  override get ended(): boolean {
    return this.#ended
  }
  override get readyState(): number {
    return this.#readyState
  }
  override get error() {
    return this.#error
  }
  override play(): Promise<void> {
    if (this.#ended) this.currentTime = 0
    this.#player?.play()
    return Promise.resolve()
  }
  override pause(): void {
    this.#player?.pause()
  }

  override get currentTime(): number {
    return this.#time
  }
  override set currentTime(seconds: number) {
    this.#time = seconds
    this.#ended = false
    if (!this.#player || this.#readyState === 0) {
      this.#startAt = seconds
      return
    }
    this.#seeking = true
    this.#player.seekTo(Math.round(seconds * 1000))
    this.#emit('seeking')
    this.#emit('timeupdate')
  }
  override get duration(): number {
    return this.#duration
  }
  override get seeking(): boolean {
    return this.#seeking
  }
  override get buffered() {
    return createTimeRange(0, 0)
  }
  override get seekable() {
    return Number.isFinite(this.#duration) ? createTimeRange(0, this.#duration) : createTimeRange(0, 0)
  }

  get audioStream(): number {
    return this.#audioStream
  }
  set audioStream(value: number) {
    if (value === this.#audioStream) return
    this.#audioStream = value
    this.#player?.setAudioStream(value)
  }
  get subtitleStream(): number {
    return this.#subtitleStream
  }
  set subtitleStream(value: number) {
    if (value === this.#subtitleStream) return
    this.#subtitleStream = value
    this.#player?.setSubtitleStream(value)
  }

  override get volume(): number {
    return this.#volume
  }
  override set volume(value: number) {
    this.#volume = value
    this.#player?.setVolume(Math.round(value * 100))
    this.#emit('volumechange')
  }
  override get muted(): boolean {
    return this.#muted
  }
  override set muted(value: boolean) {
    this.#muted = value
    this.#player?.setMuted(value)
    this.#emit('volumechange')
  }
  override get playbackRate(): number {
    return this.#rate
  }
  override set playbackRate(value: number) {
    this.#rate = value
    this.#player?.setPlaybackRate(value)
    this.#emit('ratechange')
  }

  override requestPictureInPicture(): Promise<unknown> {
    return Promise.reject(new DOMException('mpv draws the video in the window.', 'NotSupportedError'))
  }

  #load(): void {
    const player = this.#player
    if (!player) return
    player.load(
      this.#src,
      { startMilliseconds: Math.round(this.#startAt * 1000), autoplay: true },
      STREAM_DATA,
      this.#audioStream,
      this.#subtitleStream,
    )
    this.#time = this.#startAt
    this.#startAt = 0
    player.setVolume(Math.round(this.#volume * 100))
    player.setMuted(this.#muted)
    this.#emit('loadstart')
  }

  #connect(player: DesktopPlayer): void {
    const on = <Args extends unknown[]>(
      signal: { connect(f: (...a: Args) => void): void; disconnect(f: (...a: Args) => void): void },
      listener: (...args: Args) => void,
    ) => {
      signal.connect(listener)
      this.#disconnect.push(() => signal.disconnect(listener))
    }
    on(player.updateDuration, (milliseconds) => {
      this.#duration = milliseconds / 1000
      this.#emit('durationchange')
      this.#reachMetadata()
    })
    on(player.positionUpdate, (milliseconds) => {
      this.#time = milliseconds / 1000
      if (this.#seeking) {
        this.#seeking = false
        this.#emit('seeked')
      }
      this.#emit('timeupdate')
    })
    on(player.playing, () => {
      this.#reachMetadata()
      if (this.#readyState < 4) {
        this.#readyState = 4
        this.#emit('canplay')
        this.#emit('canplaythrough')
      }
      this.#paused = false
      this.#emit('play')
      this.#emit('playing')
    })
    on(player.paused, () => {
      this.#paused = true
      this.#emit('pause')
    })
    on(player.buffering, (percent) => {
      if (percent < 100) this.#emit('waiting')
    })
    on(player.finished, () => {
      this.#paused = true
      this.#ended = true
      this.#emit('pause')
      this.#emit('ended')
    })
    on(player.error, (message) => {
      this.#error = new MpvError(message)
      this.#emit('error')
    })
  }

  #reachMetadata(): void {
    if (this.#readyState > 0) return
    this.#readyState = 1
    this.#emit('loadedmetadata')
    this.#readyState = 2
    this.#emit('loadeddata')
  }

  #onTextTrackChange = () => {
    this.#player?.setSubtitleStream(this.#subtitleStream)
  }

  #onPageHide = () => {
    this.#player?.stop()
    this.#player?.setVideoRectangle(-1, 0, 0, 0)
  }

  #emit(type: string): void {
    this.target?.dispatchEvent(new Event(type))
  }
}
