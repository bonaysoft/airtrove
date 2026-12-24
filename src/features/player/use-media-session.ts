import { useEffect, useRef } from 'react'

export interface MediaSessionControls {
  play: () => void
  pause: () => void
  seekBy: (seconds: number) => void
  seekTo: (seconds: number) => void
  next?: () => void
}

export function useMediaSession({
  title,
  subtitle,
  artwork,
  playing,
  time,
  duration,
  rate,
  seekStep,
  controls,
}: {
  title: string
  subtitle?: string
  artwork?: string | null
  playing: boolean
  time: number
  duration: number
  rate: number
  seekStep: number
  controls: MediaSessionControls
}) {
  const session = typeof navigator === 'undefined' ? undefined : navigator.mediaSession
  const latest = useRef(controls)
  latest.current = controls
  const hasNext = Boolean(controls.next)

  useEffect(() => {
    if (!session || typeof MediaMetadata === 'undefined') return
    session.metadata = new MediaMetadata({
      title: subtitle ?? title,
      artist: subtitle ? title : '',
      artwork: artwork ? [{ src: new URL(artwork, window.location.href).href }] : [],
    })
    return () => {
      session.metadata = null
    }
  }, [session, title, subtitle, artwork])

  useEffect(() => {
    if (!session) return
    const handlers: Array<[MediaSessionAction, MediaSessionActionHandler | null]> = [
      ['play', () => latest.current.play()],
      ['pause', () => latest.current.pause()],
      ['seekbackward', (details) => latest.current.seekBy(-(details.seekOffset ?? seekStep))],
      ['seekforward', (details) => latest.current.seekBy(details.seekOffset ?? seekStep)],
      [
        'seekto',
        (details) => {
          if (details.seekTime !== undefined) latest.current.seekTo(details.seekTime)
        },
      ],
      ['nexttrack', hasNext ? () => latest.current.next?.() : null],
    ]
    for (const [action, handler] of handlers) setHandler(session, action, handler)
    return () => {
      for (const [action] of handlers) setHandler(session, action, null)
    }
  }, [session, seekStep, hasNext])

  useEffect(() => {
    if (session) session.playbackState = playing ? 'playing' : 'paused'
  }, [session, playing])

  const position = useRef(time)
  position.current = time
  const bucket = Math.floor(time / 5)
  // biome-ignore lint/correctness/useExhaustiveDependencies: bucket and playing are when to send it again
  useEffect(() => {
    if (!session?.setPositionState || !(duration > 0)) return
    try {
      session.setPositionState({
        duration,
        playbackRate: rate,
        position: Math.min(Math.max(0, position.current), duration),
      })
    } catch {}
  }, [session, duration, rate, bucket, playing])
}

function setHandler(session: MediaSession, action: MediaSessionAction, handler: MediaSessionActionHandler | null) {
  try {
    session.setActionHandler(action, handler)
  } catch {}
}
