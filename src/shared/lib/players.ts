import { PLAYER_KINDS, type PlayerKind } from '@shared/types/library'

export const PLAYERS: readonly PlayerKind[] = PLAYER_KINDS

export const PLAYER_NAMES: Record<Exclude<PlayerKind, 'web'>, string> = {
  iina: 'IINA',
  vlc: 'VLC',
  infuse: 'Infuse',
}

export function effectivePlayer(preferred: PlayerKind | undefined, webPlayable: boolean): PlayerKind {
  const player = preferred ?? 'web'
  return player === 'web' && !webPlayable ? 'iina' : player
}

export function isAppleMobile(nav: Pick<Navigator, 'userAgent' | 'maxTouchPoints'> = navigator): boolean {
  if (/iPhone|iPad|iPod/.test(nav.userAgent)) return true
  return /Macintosh/.test(nav.userAgent) && nav.maxTouchPoints > 1
}

export function externalPlayerUrl(
  player: Exclude<PlayerKind, 'web'>,
  address: string,
  options: { positionSeconds?: number; appleMobile?: boolean } = {},
): string | null {
  const url = encodeURIComponent(address)
  switch (player) {
    case 'iina':
      return `iina://open?url=${url}`
    case 'infuse': {
      const position = Math.floor(options.positionSeconds ?? 0)
      return `infuse://x-callback-url/play?url=${url}${position > 0 ? `&position=${position}` : ''}`
    }
    case 'vlc':
      return options.appleMobile ? `vlc-x-callback://x-callback-url/stream?url=${url}` : null
  }
}

export function formatClock(totalSeconds: number): string {
  const seconds = Math.max(0, Math.floor(Number.isFinite(totalSeconds) ? totalSeconds : 0))
  const h = Math.floor(seconds / 3600)
  const m = Math.floor((seconds % 3600) / 60)
  const s = seconds % 60
  const pad = (value: number) => String(value).padStart(2, '0')
  return h > 0 ? `${h}:${pad(m)}:${pad(s)}` : `${m}:${pad(s)}`
}

export function timeLeft(positionSeconds: number, durationSeconds: number): { hours: number; minutes: number } {
  const left = Math.max(60, durationSeconds - positionSeconds)
  const minutes = Math.round(left / 60)
  return { hours: Math.floor(minutes / 60), minutes: minutes % 60 }
}

export function canResume(positionSeconds: number, durationSeconds: number | null): boolean {
  if (positionSeconds < 30) return false
  if (durationSeconds === null) return true
  return positionSeconds < durationSeconds * 0.9
}
