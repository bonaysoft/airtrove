export interface DesktopSignal<Args extends unknown[]> {
  connect(listener: (...args: Args) => void): void
  disconnect(listener: (...args: Args) => void): void
}

export interface DesktopPlayer {
  load(
    url: string,
    options: { startMilliseconds: number; autoplay: boolean },
    streamdata: DesktopStreamData,
    audioStream: number,
    subtitleStream: number,
  ): void
  play(): void
  pause(): void
  stop(): void
  seekTo(milliseconds: number): void
  setVolume(volume: number): void
  setMuted(muted: boolean): void
  setPlaybackRate(rate: number): void
  setAudioStream(stream: number): void
  setSubtitleStream(stream: number): void
  setVideoRectangle(x: number, y: number, width: number, height: number): void
  playing: DesktopSignal<[]>
  paused: DesktopSignal<[]>
  finished: DesktopSignal<[]>
  error: DesktopSignal<[string]>
  buffering: DesktopSignal<[number]>
  positionUpdate: DesktopSignal<[number]>
  updateDuration: DesktopSignal<[number]>
}

export interface DesktopStreamData {
  type: 'video'
  headers: Record<string, string>
  metadata: Record<string, unknown>
  media: Record<string, unknown>
}

interface DesktopWindow {
  NativeShell?: unknown
  apiPromise?: Promise<{ player: DesktopPlayer }>
}

export function inJellyfinDesktop(): boolean {
  if (typeof window === 'undefined') return false
  const desktop = window as DesktopWindow
  return typeof desktop.NativeShell === 'object' && desktop.apiPromise instanceof Promise
}

export function desktopContext(): 'desktop' | undefined {
  return inJellyfinDesktop() ? 'desktop' : undefined
}

export async function desktopPlayer(): Promise<DesktopPlayer> {
  const desktop = window as DesktopWindow
  if (!desktop.apiPromise) throw new Error('Not running in Jellyfin Desktop.')
  return (await desktop.apiPromise).player
}
