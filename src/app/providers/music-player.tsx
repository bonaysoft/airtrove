import type { LibraryTrack } from '@shared/types/library'
import { createContext, type ReactNode, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react'

export interface MusicPlayer {
  queue: LibraryTrack[]
  index: number
  current: LibraryTrack | null
  book: AudiobookPlayback | null
  playing: boolean
  position: number
  duration: number
  volume: number
  rate: number
  sleep: SleepTimer
  play(tracks: LibraryTrack[], start?: number, options?: { shuffle?: boolean }): void
  playBook(session: AudiobookSession, from?: { part: number; seconds: number }): void
  toggle(): void
  next(): void
  previous(): void
  jump(index: number): void
  seek(seconds: number): void
  skip(delta: number): void
  playChapter(index: number): void
  setVolume(volume: number): void
  setRate(rate: number): void
  setSleep(timer: SleepTimerChoice): void
  close(): void
}

export interface AudiobookSession {
  bookKey: string
  title: string
  author: string | null
  coverUrl: string | null
  parts: Array<{ fileId: string; title: string; streamUrl: string }>
  chapters: AudiobookChapter[]
  onProgress?: (progress: AudiobookProgress) => void
}

export interface AudiobookChapter {
  title: string
  part: number
  start: number
}

export interface AudiobookProgress {
  fileId: string
  seconds: number
  fraction: number
  chapter: string
}

export interface AudiobookPlayback {
  session: AudiobookSession
  part: number
  chapter: number
}

export type SleepTimerChoice = { kind: 'off' } | { kind: 'minutes'; minutes: number } | { kind: 'chapter' }
export type SleepTimer = { kind: 'off' } | { kind: 'at'; endsAt: number } | { kind: 'chapter' }

export const PLAYBACK_RATES = [0.8, 1, 1.25, 1.5, 1.75, 2] as const

const MusicPlayerContext = createContext<MusicPlayer | null>(null)

const RESTART_AFTER_SECONDS = 3
const SAVE_EVERY_MS = 15_000

export function MusicPlayerProvider({ children }: { children: ReactNode }) {
  const audio = useRef<HTMLAudioElement | null>(null)
  const [queue, setQueue] = useState<LibraryTrack[]>([])
  const [index, setIndex] = useState(0)
  const [session, setSession] = useState<AudiobookSession | null>(null)
  const [part, setPart] = useState(0)
  const [playing, setPlaying] = useState(false)
  const [position, setPosition] = useState(0)
  const [duration, setDuration] = useState(0)
  const [volume, setVolumeState] = useState(1)
  const [rate, setRateState] = useState(1)
  const [sleep, setSleepState] = useState<SleepTimer>({ kind: 'off' })
  const [loads, setLoads] = useState(0)
  const startAt = useRef(0)
  const current = session ? null : (queue[index] ?? null)
  const source = session ? (session.parts[part]?.streamUrl ?? null) : (current?.streamUrl ?? null)
  const sourceRef = useRef({ source, durationMs: current?.durationMs ?? null })
  sourceRef.current = { source, durationMs: current?.durationMs ?? null }

  // biome-ignore lint/correctness/useExhaustiveDependencies: `loads` restarts the same source on purpose
  useEffect(() => {
    const element = audio.current
    const { source: src, durationMs } = sourceRef.current
    if (!element) return
    if (!src) {
      element.pause()
      element.removeAttribute('src')
      return
    }
    element.src = src
    element.defaultPlaybackRate = rate
    element.playbackRate = rate
    const at = startAt.current
    startAt.current = 0
    if (at > 0) element.currentTime = at
    setPosition(at)
    setDuration((durationMs ?? 0) / 1000)
    void element.play().catch(() => setPlaying(false))
  }, [source, loads])

  const chapter = session ? chapterAt(session.chapters, part, position) : 0

  const progressRef = useRef<AudiobookProgress | null>(null)
  progressRef.current = session ? progressOf(session, part, chapter, position, duration) : null
  const save = useCallback(() => {
    const progress = progressRef.current
    if (!session?.onProgress || !progress) return
    if (session.parts.some((item) => item.fileId === progress.fileId)) session.onProgress(progress)
  }, [session])
  useEffect(() => {
    if (!session || !playing) return
    const timer = window.setInterval(save, SAVE_EVERY_MS)
    return () => {
      window.clearInterval(timer)
      save()
    }
  }, [session, playing, save])

  const sleepChapter = useRef<number | null>(null)
  useEffect(() => {
    if (sleep.kind !== 'at') return
    const wait = Math.max(0, sleep.endsAt - Date.now())
    const timer = window.setTimeout(() => {
      audio.current?.pause()
      setSleepState({ kind: 'off' })
    }, wait)
    return () => window.clearTimeout(timer)
  }, [sleep])
  useEffect(() => {
    if (sleep.kind !== 'chapter') {
      sleepChapter.current = null
      return
    }
    if (sleepChapter.current === null) sleepChapter.current = chapter
    else if (chapter !== sleepChapter.current) {
      audio.current?.pause()
      setSleepState({ kind: 'off' })
    }
  }, [sleep, chapter])

  const play = useCallback((tracks: LibraryTrack[], start = 0, options?: { shuffle?: boolean }) => {
    if (tracks.length === 0) return
    const ordered = options?.shuffle ? shuffled(tracks) : tracks
    setSession(null)
    setQueue(ordered)
    setIndex(options?.shuffle ? 0 : Math.min(Math.max(start, 0), ordered.length - 1))
    setLoads((value) => value + 1)
  }, [])

  const playBook = useCallback((next: AudiobookSession, from?: { part: number; seconds: number }) => {
    if (next.parts.length === 0) return
    setQueue([])
    setIndex(0)
    setSession(next)
    setPart(Math.min(Math.max(from?.part ?? 0, 0), next.parts.length - 1))
    startAt.current = Math.max(0, from?.seconds ?? 0)
    setLoads((value) => value + 1)
  }, [])

  const toPart = useCallback(
    (target: number, seconds: number) => {
      const element = audio.current
      if (target === part && element) {
        element.currentTime = seconds
        setPosition(seconds)
        if (element.paused) void element.play().catch(() => setPlaying(false))
        return
      }
      startAt.current = seconds
      setPart(target)
    },
    [part],
  )

  const next = useCallback(() => {
    if (session) {
      if (part + 1 < session.parts.length) toPart(part + 1, 0)
      else audio.current?.pause()
      return
    }
    setIndex((value) => {
      if (value + 1 < queue.length) return value + 1
      audio.current?.pause()
      return value
    })
  }, [queue.length, session, part, toPart])

  const previous = useCallback(() => {
    const element = audio.current
    if (session) {
      const here = session.chapters[chapter]
      const elapsed = here ? position - here.start : position
      const target = elapsed > RESTART_AFTER_SECONDS || chapter === 0 ? chapter : chapter - 1
      const to = session.chapters[target]
      if (to) toPart(to.part, to.start)
      return
    }
    if (element && element.currentTime > RESTART_AFTER_SECONDS) {
      element.currentTime = 0
      return
    }
    setIndex((value) => Math.max(0, value - 1))
  }, [session, chapter, position, toPart])

  const value = useMemo<MusicPlayer>(
    () => ({
      queue,
      index,
      current,
      book: session ? { session, part, chapter } : null,
      playing,
      position,
      duration,
      volume,
      rate,
      sleep,
      play,
      playBook,
      next,
      previous,
      toggle() {
        const element = audio.current
        if (!element || !source) return
        if (playing) element.pause()
        else void element.play().catch(() => setPlaying(false))
      },
      jump(target) {
        if (target >= 0 && target < queue.length) setIndex(target)
      },
      seek(seconds) {
        const element = audio.current
        if (!element) return
        element.currentTime = seconds
        setPosition(seconds)
      },
      skip(delta) {
        const element = audio.current
        if (!element) return
        const end = Number.isFinite(element.duration) ? element.duration : duration
        const target = Math.max(0, Math.min(end || Number.POSITIVE_INFINITY, element.currentTime + delta))
        element.currentTime = target
        setPosition(target)
      },
      playChapter(target) {
        const to = session?.chapters[target]
        if (to) toPart(to.part, to.start)
      },
      setVolume(level) {
        const clamped = Math.min(1, Math.max(0, level))
        if (audio.current) audio.current.volume = clamped
        setVolumeState(clamped)
      },
      setRate(next) {
        if (audio.current) {
          audio.current.defaultPlaybackRate = next
          audio.current.playbackRate = next
        }
        setRateState(next)
      },
      setSleep(choice) {
        if (choice.kind === 'minutes') setSleepState({ kind: 'at', endsAt: Date.now() + choice.minutes * 60_000 })
        else setSleepState(choice)
      },
      close() {
        save()
        setQueue([])
        setIndex(0)
        setSession(null)
        setPlaying(false)
        setSleepState({ kind: 'off' })
      },
    }),
    [
      queue,
      index,
      current,
      session,
      part,
      chapter,
      source,
      playing,
      position,
      duration,
      volume,
      rate,
      sleep,
      play,
      playBook,
      next,
      previous,
      toPart,
      save,
    ],
  )

  return (
    <MusicPlayerContext.Provider value={value}>
      {children}
      {/* biome-ignore lint/a11y/useMediaCaption: songs and audiobooks have no captions; the mini player is the control surface */}
      <audio
        ref={audio}
        preload="auto"
        data-testid="music-audio"
        onPlay={() => setPlaying(true)}
        onPause={() => setPlaying(false)}
        onTimeUpdate={(event) => setPosition(event.currentTarget.currentTime)}
        onDurationChange={(event) => {
          const seconds = event.currentTarget.duration
          if (Number.isFinite(seconds) && seconds > 0) setDuration(seconds)
        }}
        onEnded={next}
        className="hidden"
      />
    </MusicPlayerContext.Provider>
  )
}

export function useMusicPlayer(): MusicPlayer {
  const context = useContext(MusicPlayerContext)
  if (!context) throw new Error('MusicPlayerProvider is missing.')
  return context
}

export function chapterAt(chapters: readonly AudiobookChapter[], part: number, seconds: number): number {
  let found = 0
  for (let i = 0; i < chapters.length; i += 1) {
    const chapter = chapters[i]
    if (chapter.part < part || (chapter.part === part && chapter.start <= seconds + 0.25)) found = i
    else break
  }
  return found
}

export function progressOf(
  session: AudiobookSession,
  part: number,
  chapter: number,
  seconds: number,
  duration: number,
): AudiobookProgress {
  const within = duration > 0 ? Math.min(1, seconds / duration) : 0
  return {
    fileId: session.parts[part]?.fileId ?? '',
    seconds: Math.round(seconds * 10) / 10,
    fraction: Math.min(1, (part + within) / Math.max(1, session.parts.length)),
    chapter: session.chapters[chapter]?.title ?? session.parts[part]?.title ?? '',
  }
}

function shuffled<T>(items: T[]): T[] {
  const copy = [...items]
  for (let i = copy.length - 1; i > 0; i -= 1) {
    const j = Math.floor(Math.random() * (i + 1))
    ;[copy[i], copy[j]] = [copy[j], copy[i]]
  }
  return copy
}
