import type { EmbeddedTrack, ExternalSubtitle } from '@shared/types/library'
import type { PlaybackState } from '@shared/types/shelf'
import { useQueryClient } from '@tanstack/react-query'
import { Container, createPlayer, Gesture, type MediaTextTrack, SeekIndicator, useActiveTextCues } from '@videojs/react'
import { I18nProvider } from '@videojs/react/i18n'
import { Video, videoFeatures } from '@videojs/react/video'
import {
  ArrowLeft,
  Captions,
  Cast,
  Check,
  ChevronsRight,
  Download,
  ListVideo,
  LoaderCircle,
  Maximize,
  Minimize,
  Pause,
  PictureInPicture2,
  Play,
  RefreshCw,
  RotateCcw,
  RotateCw,
  RotateCwSquare,
  Settings,
  SkipForward,
  Volume1,
  Volume2,
  VolumeX,
} from 'lucide-react'
import {
  lazy,
  type ReactNode,
  type PointerEvent as ReactPointerEvent,
  type RefObject,
  Suspense,
  type SyntheticEvent,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react'
import { useTranslation } from 'react-i18next'
import { Link, useNavigate } from 'react-router'
import { type PlaybackTitle, reportPlayback } from '@/shared/api'
import { usePlayAddress } from '@/shared/lib/hooks/use-availability-queries'
import { useLeaveBack } from '@/shared/lib/hooks/use-leave-back'
import { useEmbeddedTracks } from '@/shared/lib/hooks/use-playback-queries'
import { inJellyfinDesktop } from '@/shared/lib/jellyfin-desktop'
import { formatClock } from '@/shared/lib/players'
import { queryKeys } from '@/shared/lib/query-keys'
import { cn } from '@/shared/lib/utils'
import { MpvVideo } from './mpv-video'
import {
  bufferedShares,
  clampShare,
  commandForKey,
  inIntro,
  NEXT_UP_COUNTDOWN_SECONDS,
  nextInCycle,
  nextUpStart,
  type PlayerCommand,
  pictureBottomInset,
  REPORT_INTERVAL_MS,
  rateLabel,
  SEEK_STEP_SECONDS,
  stepRate,
} from './player-model'
import {
  type PlayerPreferences,
  readPlayerPreferences,
  SUBTITLE_SIZES,
  type SubtitleSize,
  writePlayerPreferences,
} from './player-preferences'
import { PlayerStage, playerFrameClassName, usePhoneTurn } from './player-stage'
import { useMediaSession } from './use-media-session'

export interface NextEpisode {
  label: string
  stillUrl: string | null
  href: string
}

export interface EpisodeEntry {
  episodeNumber: number
  label: string
  href: string | null
  current: boolean
}

interface WebPlayerProps {
  src: string
  fileId?: string | null
  title: string
  subtitle?: string
  poster?: string | null
  logo?: string | null
  playbackTitle: PlaybackTitle | null
  playback: PlaybackState | null
  subtitles: readonly ExternalSubtitle[]
  subtitlesLoading?: boolean
  live?: { progress: number | null } | null
  next?: NextEpisode | null
  episodes?: readonly EpisodeEntry[]
  backHref: string
}

type Panel = 'tracks' | 'episodes' | 'settings' | null

interface TrackChoice {
  key: string
  label: string
  note: string | null
  disabled?: boolean
}

interface AudioChoice {
  id: string
  label: string
  note: string | null
  enabled: boolean
  disabled?: boolean
}

const SUBTITLES_OFF = 'off'

const SUBTITLE_SIZE_CLASSES: Record<SubtitleSize, string> = {
  small: 'text-[clamp(14px,1.6cqw,22px)]',
  medium: 'text-[clamp(18px,2.2cqw,30px)]',
  large: 'text-[clamp(22px,3cqw,42px)]',
}

const { Player, usePlayer } = createPlayer({ features: videoFeatures })

const HlsJsVideo = lazy(() =>
  import('@videojs/react/media/hlsjs-video').then((module) => ({ default: module.HlsJsVideo })),
)
const HLS_TYPE = 'application/vnd.apple.mpegurl'
const MEDIA_ERR_SRC_NOT_SUPPORTED = 4

type StreamProbe = 'hls' | 'refused' | 'failed'

async function probeStream(src: string): Promise<StreamProbe> {
  const response = await fetch(src, { method: 'HEAD' }).catch(() => null)
  if (!response) return 'failed'
  if (/mpegurl/i.test(response.headers.get('Content-Type') ?? '')) return 'hls'
  if (response.status !== 409) return 'failed'
  const refusal = await fetch(src).catch(() => null)
  if (!refusal) return 'failed'
  if (refusal.status !== 409) {
    void refusal.body?.cancel()
    return 'failed'
  }
  const document = (await refusal.json().catch(() => null)) as { type?: unknown } | null
  return typeof document?.type === 'string' && document.type.endsWith('/problems/uc-playback-refused')
    ? 'refused'
    : 'failed'
}

const isSubtitleTrack = (track: MediaTextTrack) => track.kind === 'subtitles' || track.kind === 'captions'

export function WebPlayer(props: WebPlayerProps) {
  const { i18n } = useTranslation()
  return (
    <I18nProvider locale={i18n.language}>
      <Player>
        <PlayerSurface {...props} />
      </Player>
    </I18nProvider>
  )
}

function PlayerSurface({
  src,
  title,
  subtitle,
  poster,
  logo,
  playbackTitle,
  playback,
  subtitles,
  subtitlesLoading,
  live,
  next,
  episodes,
  backHref,
  fileId,
}: WebPlayerProps) {
  const { t, i18n } = useTranslation()
  const navigate = useNavigate()
  const queryClient = useQueryClient()
  const store = usePlayer()
  const videoRef = useRef<HTMLVideoElement>(null)
  const mpv = Boolean(fileId) && inJellyfinDesktop()
  const mpvAddress = usePlayAddress(mpv ? (fileId ?? null) : null)

  const paused = usePlayer((state) => state.paused)
  const waiting = usePlayer((state) => state.waiting || (!state.canPlay && !state.error))
  const firstLoad = usePlayer((state) => !state.canPlay)
  const [hls, setHls] = useState(false)
  const [probing, setProbing] = useState(false)
  const [refusalSrc, setRefusalSrc] = useState<string | null>(null)
  const refusal = refusalSrc === src
  const hlsSource = useMemo(() => ({ src, type: HLS_TYPE }), [src])
  const failed = (usePlayer((state) => state.error !== null) && !probing) || mpvAddress.isError
  const time = usePlayer((state) => state.currentTime)
  const mediaDuration = usePlayer((state) => state.duration)
  const bufferedRanges = usePlayer((state) => state.buffered)
  const volume = usePlayer((state) => state.volume)
  const muted = usePlayer((state) => state.muted)
  const fullscreen = usePlayer((state) => state.isFullscreen)
  const { turned, sideways, toggle: toggleTurn } = usePhoneTurn(fullscreen)
  const [touchedBackHalf, setTouchedBackHalf] = useState(false)
  const pipAvailable = usePlayer((state) => state.pictureInPictureAvailability === 'available') && !mpv
  const inPictureInPicture = usePlayer((state) => state.isPictureInPicture)
  const remoteAvailable = usePlayer((state) => state.remotePlaybackAvailability === 'available') && !mpv
  const remoteConnected = usePlayer((state) => state.remotePlaybackState !== 'disconnected')
  const rate = usePlayer((state) => state.playbackRate)
  const rates = usePlayer((state) => state.playbackRates)
  const rateAvailable = usePlayer((state) => state.playbackRateAvailability === 'available')
  const userActive = usePlayer((state) => state.controlsVisible)
  const textTrackList = usePlayer((state) => state.textTrackList)
  const audioTrackList = usePlayer((state) => state.audioTrackList)

  const duration = mediaDuration || playback?.durationSeconds || 0
  const playing = !paused
  const [panel, setPanel] = useState<Panel>(null)
  const [nextDismissed, setNextDismissed] = useState(false)
  const [countdown, setCountdown] = useState<number | null>(null)
  const resumed = useRef(false)
  const pickedSubtitle = useRef(false)
  const pickedAudio = useRef(false)
  const [audioStream, setAudioStream] = useState(1)
  const [subtitleStream, setSubtitleStream] = useState(-1)
  const embeddedQuery = useEmbeddedTracks(fileId && (mpv || panel === 'tracks') ? fileId : null)
  const embeddedTracks = useMemo(() => embeddedQuery.data ?? [], [embeddedQuery.data])
  const embeddedAudio = useMemo(() => embeddedTracks.filter((track) => track.kind === 'audio'), [embeddedTracks])
  const embeddedSubtitles = useMemo(() => embeddedTracks.filter((track) => track.kind === 'subtitle'), [embeddedTracks])

  const [preferences, setPreferences] = useState(readPlayerPreferences)
  const [restored, setRestored] = useState(false)
  useEffect(() => {
    const restore = () => {
      if (!store.target) return false
      const saved = readPlayerPreferences()
      store.setVolume(saved.volume)
      store.setMuted(saved.muted)
      store.setPlaybackRate(saved.rate)
      setRestored(true)
      return true
    }
    if (restore()) return
    const unsubscribe = store.subscribe(() => {
      if (restore()) unsubscribe()
    })
    return unsubscribe
  }, [store])
  const updatePreferences = useCallback((change: Partial<PlayerPreferences>) => {
    setPreferences((current) => {
      const updated = { ...current, ...change }
      writePlayerPreferences(updated)
      return updated
    })
  }, [])
  useEffect(() => {
    if (restored) updatePreferences({ volume, muted, rate })
  }, [restored, volume, muted, rate, updatePreferences])

  const position = useRef({ time: 0, duration: Number.NaN })
  useEffect(() => {
    if (mediaDuration > 0) position.current = { time, duration: mediaDuration }
  }, [time, mediaDuration])
  const report = useCallback(
    (stopped: boolean, keepalive = false) => {
      const { currentTime, duration: length, ended } = store.state
      if (length > 0) position.current = { time: ended ? length : currentTime, duration: length }
      const { time: at, duration: known } = position.current
      if (!playbackTitle || !resumed.current || !Number.isFinite(at) || at <= 0) return
      void reportPlayback(
        playbackTitle,
        { positionSeconds: at, durationSeconds: Number.isFinite(known) ? known : null, stopped },
        { keepalive },
      ).catch(() => undefined)
    },
    [playbackTitle, store],
  )

  useEffect(() => {
    if (!playing) return
    const timer = window.setInterval(() => report(false), REPORT_INTERVAL_MS)
    return () => window.clearInterval(timer)
  }, [playing, report])

  useEffect(() => {
    const onHide = () => report(true, true)
    window.addEventListener('pagehide', onHide)
    return () => {
      window.removeEventListener('pagehide', onHide)
      report(true, true)
      void queryClient.invalidateQueries({ queryKey: queryKeys.playback.root })
      void queryClient.invalidateQueries({ queryKey: queryKeys.library.root })
    }
  }, [report, queryClient])

  const subtitleTracks = useMemo(() => textTrackList.filter(isSubtitleTrack), [textTrackList])
  const embeddedLabel = useCallback(
    (track: EmbeddedTrack) => {
      const language = languageName(track.language, i18n.language)
      const title = track.title
      const parts: string[] = []
      if (language && !title?.toLowerCase().includes(language.toLowerCase())) parts.push(language)
      if (title) parts.push(title)
      if (parts.length > 0) return parts.join(' · ')
      return track.kind === 'audio' ? t('playerTrackNumber', { number: track.index }) : t('playerTrackUnnamed')
    },
    [i18n.language, t],
  )
  const storedTextTracks = useMemo<TrackChoice[]>(
    () => [
      { key: SUBTITLES_OFF, label: t('playerSubtitlesOff'), note: null },
      ...subtitleTracks.map((track) => {
        const stored = subtitles.find((candidate) => `subtitle-${candidate.id}` === track.id)
        return {
          key: track.id,
          label: track.label || languageName(track.language, i18n.language) || t('playerTrackUnnamed'),
          note: stored
            ? t('playerSubtitleExternal', { format: stored.format.toUpperCase() })
            : t('playerSubtitleEmbedded'),
        }
      }),
    ],
    [subtitleTracks, subtitles, t, i18n.language],
  )
  const textTracks = useMemo<TrackChoice[]>(() => {
    if (mpv) {
      return [
        ...storedTextTracks,
        ...embeddedSubtitles.map((track) => ({
          key: `embedded-subtitle-${track.index}`,
          label: embeddedLabel(track),
          note: t('playerSubtitleEmbedded'),
        })),
      ]
    }
    if (subtitleTracks.some((track) => !track.id.startsWith('subtitle-'))) return storedTextTracks
    return [
      ...storedTextTracks,
      ...embeddedSubtitles.map((track) => ({
        key: `embedded-subtitle-${track.index}`,
        label: embeddedLabel(track),
        note: t('playerSubtitleEmbedded'),
        disabled: true,
      })),
    ]
  }, [mpv, storedTextTracks, embeddedSubtitles, subtitleTracks, embeddedLabel, t])
  const selectableTextTracks = useMemo(() => textTracks.filter((choice) => !choice.disabled), [textTracks])
  const activeEmbeddedSubtitle = mpv ? embeddedSubtitles.find((track) => track.index === subtitleStream) : undefined
  const textTrack = activeEmbeddedSubtitle
    ? `embedded-subtitle-${activeEmbeddedSubtitle.index}`
    : (subtitleTracks.find((track) => track.mode === 'showing')?.id ?? SUBTITLES_OFF)

  const audioTracks = useMemo<AudioChoice[]>(() => {
    if (mpv && embeddedAudio.length > 0) {
      return embeddedAudio.map((track) => ({
        id: `embedded-audio-${track.index}`,
        label: embeddedLabel(track),
        note: null,
        enabled: track.index === audioStream,
      }))
    }
    if (!mpv && audioTrackList.length >= 2) {
      return audioTrackList.map((track, index) => ({
        id: track.id,
        label:
          embeddedAudio.length === audioTrackList.length
            ? embeddedLabel(embeddedAudio[index] as EmbeddedTrack)
            : track.label ||
              languageName(track.language, i18n.language) ||
              t('playerTrackNumber', { number: index + 1 }),
        note: track.kind === 'commentary' ? t('playerAudioCommentary') : null,
        enabled: track.enabled,
      }))
    }
    if (!mpv) {
      if (embeddedAudio.length === 1) {
        const track = embeddedAudio[0] as EmbeddedTrack
        return [{ id: `embedded-audio-${track.index}`, label: embeddedLabel(track), note: null, enabled: true }]
      }
      if (embeddedAudio.length >= 2) {
        return [
          { id: 'default', label: t('playerAudioDefault'), note: null, enabled: true },
          ...embeddedAudio.map((track) => ({
            id: `embedded-audio-${track.index}`,
            label: embeddedLabel(track),
            note: null,
            enabled: false,
            disabled: true,
          })),
        ]
      }
    }
    return audioTrackList.map((track, index) => ({
      id: track.id,
      label:
        track.label || languageName(track.language, i18n.language) || t('playerTrackNumber', { number: index + 1 }),
      note: track.kind === 'commentary' ? t('playerAudioCommentary') : null,
      enabled: track.enabled,
    }))
  }, [mpv, embeddedAudio, embeddedLabel, audioStream, audioTrackList, t, i18n.language])

  const selectTextTrack = useCallback(
    (key: string) => {
      if (!store.target) return
      store.selectSubtitlesTrack(key === SUBTITLES_OFF ? null : key)
    },
    [store],
  )

  const chooseEmbeddedSubtitle = useCallback(
    (track: EmbeddedTrack) => {
      setSubtitleStream(track.index)
      selectTextTrack(SUBTITLES_OFF)
    },
    [selectTextTrack],
  )

  const chooseTextTrack = useCallback(
    (key: string) => {
      pickedSubtitle.current = true
      const embedded = mpv ? embeddedSubtitles.find((track) => `embedded-subtitle-${track.index}` === key) : undefined
      if (embedded) {
        chooseEmbeddedSubtitle(embedded)
        if (embedded.language !== 'und') updatePreferences({ subtitleLanguage: embedded.language })
        return
      }
      if (mpv) setSubtitleStream(-1)
      selectTextTrack(key)
      const language = subtitleTracks.find((track) => track.id === key)?.language
      if (key === SUBTITLES_OFF) updatePreferences({ subtitleLanguage: SUBTITLES_OFF })
      else if (language && language !== 'und') updatePreferences({ subtitleLanguage: language })
    },
    [mpv, embeddedSubtitles, chooseEmbeddedSubtitle, selectTextTrack, subtitleTracks, updatePreferences],
  )

  const chooseAudio = useCallback(
    (id: string) => {
      if (mpv) {
        const track = embeddedAudio.find((candidate) => `embedded-audio-${candidate.index}` === id)
        if (track) {
          pickedAudio.current = true
          setAudioStream(track.index)
          return
        }
      }
      if (id === 'default' || id.startsWith('embedded-audio-')) return
      store.selectAudioTrack(id)
    },
    [mpv, embeddedAudio, store],
  )

  useEffect(() => {
    if (!mpv || pickedAudio.current || embeddedAudio.length === 0) return
    const preferred = embeddedAudio.find((track) => track.isDefault)?.index ?? 1
    setAudioStream(preferred)
  }, [mpv, embeddedAudio])

  useEffect(() => {
    if (mpv) return
    if (pickedSubtitle.current || subtitleTracks.length === 0) return
    pickedSubtitle.current = true
    const chosen = preferences.subtitleLanguage
    if (chosen === SUBTITLES_OFF) {
      selectTextTrack(SUBTITLES_OFF)
      return
    }
    const loaded = (candidate: ExternalSubtitle) =>
      subtitleTracks.some((track) => track.id === `subtitle-${candidate.id}`)
    const candidates = subtitles.filter(loaded)
    const preferred =
      (chosen
        ? candidates.find((candidate) => matchesLanguage(candidate.language, canonicalLanguage(chosen)))
        : undefined) ??
      candidates.find((candidate) => candidate.isDefault || candidate.isForced) ??
      candidates.find((candidate) => matchesLanguage(candidate.language, i18n.language))
    if (preferred) selectTextTrack(`subtitle-${preferred.id}`)
  }, [mpv, subtitleTracks, subtitles, i18n.language, selectTextTrack, preferences.subtitleLanguage])

  useEffect(() => {
    if (!mpv || pickedSubtitle.current) return
    if (subtitlesLoading) return
    if (!embeddedQuery.isSuccess && !embeddedQuery.isError) return
    if (subtitles.length > 0 && subtitleTracks.length === 0) return
    if (subtitleTracks.length === 0 && embeddedSubtitles.length === 0) return
    pickedSubtitle.current = true
    const chosen = preferences.subtitleLanguage
    if (chosen === SUBTITLES_OFF) {
      setSubtitleStream(-1)
      selectTextTrack(SUBTITLES_OFF)
      return
    }
    const loaded = (candidate: ExternalSubtitle) =>
      subtitleTracks.some((track) => track.id === `subtitle-${candidate.id}`)
    const candidates = subtitles.filter(loaded)
    const stored = chosen
      ? candidates.find((candidate) => matchesLanguage(candidate.language, canonicalLanguage(chosen)))
      : undefined
    if (stored) {
      setSubtitleStream(-1)
      selectTextTrack(`subtitle-${stored.id}`)
      return
    }
    const embedded = chosen
      ? embeddedSubtitles.find((track) => !track.isForced && matchesLanguage(track.language, canonicalLanguage(chosen)))
      : undefined
    if (embedded) {
      chooseEmbeddedSubtitle(embedded)
      return
    }
    const preferred =
      candidates.find((candidate) => candidate.isDefault || candidate.isForced) ??
      candidates.find((candidate) => matchesLanguage(candidate.language, i18n.language))
    if (preferred) selectTextTrack(`subtitle-${preferred.id}`)
  }, [
    mpv,
    subtitlesLoading,
    embeddedQuery.isSuccess,
    embeddedQuery.isError,
    subtitleTracks,
    embeddedSubtitles,
    subtitles,
    i18n.language,
    selectTextTrack,
    chooseEmbeddedSubtitle,
    preferences.subtitleLanguage,
  ])

  const [nativeFullscreen, setNativeFullscreen] = useState(false)
  useEffect(() => {
    const element = videoRef.current
    if (!element) return
    const begin = () => setNativeFullscreen(true)
    const end = () => setNativeFullscreen(false)
    element.addEventListener('webkitbeginfullscreen', begin)
    element.addEventListener('webkitendfullscreen', end)
    return () => {
      element.removeEventListener('webkitbeginfullscreen', begin)
      element.removeEventListener('webkitendfullscreen', end)
    }
  }, [])
  const browserDrawsCues = inPictureInPicture || nativeFullscreen
  const showingFilter = useCallback((track: MediaTextTrack) => track.id === textTrack, [textTrack])
  const activeCues = useActiveTextCues(showingFilter)
  const cueLines = textTrack === SUBTITLES_OFF ? [] : activeCues.map((cue) => cue.text.replace(/<[^>]+>/g, ''))
  const pictureInset = usePictureBottomInset(videoRef)

  useEffect(() => {
    if (panel === null && !failed) return
    return store.requestControlsLock()
  }, [panel, failed, store])

  const showControls = useCallback(() => store.toggleControls(true), [store])

  const togglePlay = useCallback(() => {
    if (store.state.paused || store.state.ended) void store.play().catch(() => undefined)
    else store.pause()
  }, [store])

  const seekTo = useCallback(
    (seconds: number) => {
      const length = store.state.duration
      void store.seek(Math.min(Math.max(0, seconds), length > 0 ? length : seconds))
    },
    [store],
  )

  const toggleFullscreen = useCallback(() => {
    void (store.state.isFullscreen ? store.exitFullscreen() : store.requestFullscreen()).catch(() => undefined)
  }, [store])

  const intro = playback?.intro ?? null
  const showSkip = inIntro(time, intro)
  const nextAt = next ? nextUpStart(duration, playback?.credits ?? null) : null
  const showNext = Boolean(next) && nextAt !== null && time >= nextAt && !nextDismissed

  const goNext = useCallback(() => {
    if (!next) return
    report(true, true)
    navigate(next.href, { replace: true })
  }, [next, navigate, report])

  useEffect(() => {
    if (!showNext) {
      setCountdown(null)
      return
    }
    setCountdown(NEXT_UP_COUNTDOWN_SECONDS)
    const timer = window.setInterval(() => {
      setCountdown((value) => (value === null ? null : value - 1))
    }, 1000)
    return () => window.clearInterval(timer)
  }, [showNext])
  useEffect(() => {
    if (countdown !== null && countdown <= 0) goNext()
  }, [countdown, goNext])

  const runCommand = useCallback(
    (command: PlayerCommand) => {
      switch (command.type) {
        case 'toggle-play':
          togglePlay()
          break
        case 'seek-by':
          seekTo(store.state.currentTime + command.seconds)
          break
        case 'volume-by': {
          const value = store.setVolume(store.state.volume + command.delta)
          store.setMuted(value === 0)
          break
        }
        case 'toggle-mute':
          store.setMuted(!store.state.muted)
          break
        case 'toggle-fullscreen':
          toggleFullscreen()
          break
        case 'cycle-subtitles':
          chooseTextTrack(
            nextInCycle(
              selectableTextTracks.map((choice) => choice.key),
              textTrack,
            ),
          )
          break
        case 'next-episode':
          goNext()
          break
        case 'skip-intro':
          if (intro && inIntro(store.state.currentTime, intro)) seekTo(intro.end)
          break
        case 'escape':
          if (panel) setPanel(null)
          break
        case 'seek-to-share':
          if (store.state.duration > 0) seekTo(store.state.duration * command.share)
          break
        case 'speed':
          store.setPlaybackRate(
            stepRate(
              store.state.playbackRates,
              videoRef.current?.playbackRate ?? store.state.playbackRate,
              command.direction,
            ),
          )
          break
      }
      showControls()
    },
    [
      store,
      togglePlay,
      seekTo,
      toggleFullscreen,
      chooseTextTrack,
      selectableTextTracks,
      textTrack,
      goNext,
      intro,
      panel,
      showControls,
    ],
  )

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      const target = event.target instanceof Element ? event.target : null
      if (target?.closest('input, textarea, select, [contenteditable="true"]')) return
      const command = commandForKey(event)
      if (!command) return
      event.preventDefault()
      runCommand(command)
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [runCommand])

  useEffect(() => {
    if (resumed.current || mediaDuration <= 0) return
    resumed.current = true
    const at = playback?.positionSeconds ?? 0
    if (at > 0 && at < mediaDuration - 5) void store.seek(at)
  }, [mediaDuration, playback, store])

  const onEnded = () => {
    report(true)
    if (next && !nextDismissed) goNext()
  }

  // [spec: cloud-drives/quark-hls-playback] [spec: playback/uc-refused]
  const playHlsInstead = (event: SyntheticEvent<HTMLVideoElement>) => {
    if (event.currentTarget.error?.code !== MEDIA_ERR_SRC_NOT_SUPPORTED) return
    setProbing(true)
    void probeStream(src).then((outcome) => {
      if (outcome === 'hls') {
        store.dismissError()
        setHls(true)
      } else if (outcome === 'refused') {
        setRefusalSrc(src)
      }
      setProbing(false)
    })
  }

  const retry = () => {
    const element = videoRef.current
    if (!element) return
    const at = position.current.time
    setRefusalSrc(null)
    store.dismissError()
    element.load()
    if (at > 0) void store.seek(at)
    void store.play().catch(() => undefined)
  }

  useMediaSession({
    title,
    subtitle,
    artwork: poster,
    playing,
    time,
    duration,
    rate,
    seekStep: SEEK_STEP_SECONDS,
    controls: {
      play: () => void store.play().catch(() => undefined),
      pause: () => store.pause(),
      seekBy: (seconds) => seekTo(store.state.currentTime + seconds),
      seekTo,
      next: next ? goNext : undefined,
    },
  })

  const VolumeIcon = muted || volume === 0 ? VolumeX : volume < 0.5 ? Volume1 : Volume2
  const currentSubtitle = selectableTextTracks.find(
    (choice) => choice.key === textTrack && choice.key !== SUBTITLES_OFF,
  )
  const chromeVisible = userActive || panel !== null || failed
  const share = duration ? clampShare(time / duration) : 0
  const buffered = useMemo(() => bufferedShares(bufferedRanges, mediaDuration), [bufferedRanges, mediaDuration])

  const subtitleTrackElements = subtitles.map((track) => (
    <track
      key={track.id}
      id={`subtitle-${track.id}`}
      kind="subtitles"
      src={track.links.vtt}
      srcLang={track.language === 'und' ? undefined : track.language}
      label={track.label}
    />
  ))

  const mediaProps = {
    ref: videoRef,
    poster: poster ?? undefined,
    autoPlay: true,
    playsInline: true,
    preload: 'auto' as const,
    'aria-label': subtitle ? `${title} · ${subtitle}` : title,
    className: cn(
      'absolute inset-0 size-full object-contain',
      !browserDrawsCues &&
        '[&::-webkit-media-text-track-display-backdrop]:bg-transparent [&::-webkit-media-text-track-display]:invisible [&::cue]:bg-transparent [&::cue]:text-transparent',
    ),
    onPause: () => report(false),
    onEnded,
    children: subtitleTrackElements,
  }

  return (
    <PlayerStage>
      <Container
        data-theme="dark"
        className={cn(
          playerFrameClassName(turned),
          'touch-manipulation bg-shade [html.mpv-video_&]:bg-transparent',
          !chromeVisible && 'cursor-none',
        )}
        onPointerDownCapture={(event) => {
          if (!turned) return
          const box = event.currentTarget.getBoundingClientRect()
          setTouchedBackHalf(event.clientY < box.top + box.height / 2)
        }}
      >
        {mpv ? (
          mpvAddress.data ? (
            <MpvVideo
              ref={videoRef}
              src={mpvAddress.data.url}
              audioStream={audioStream}
              subtitleStream={subtitleStream}
              poster={poster ?? undefined}
              aria-label={subtitle ? `${title} · ${subtitle}` : title}
              className="absolute inset-0 size-full object-contain [&::cue]:bg-transparent [&::cue]:text-transparent [html.mpv-video_&]:invisible"
              onPause={() => report(false)}
              onEnded={onEnded}
            >
              {subtitleTrackElements}
            </MpvVideo>
          ) : poster ? (
            <img src={poster} alt="" className="absolute inset-0 size-full object-contain" />
          ) : null
        ) : hls ? (
          <Suspense fallback={null}>
            <HlsJsVideo {...mediaProps} source={hlsSource} />
          </Suspense>
        ) : (
          <Video {...mediaProps} src={src} onError={playHlsInstead} />
        )}

        <Gesture type="tap" pointer="mouse" action="togglePaused" />
        <Gesture type="tap" pointer="touch" action="toggleControls" />
        <Gesture type="doubletap" pointer="mouse" action="toggleFullscreen" />
        {turned ? (
          <Gesture
            type="doubletap"
            pointer="touch"
            action="seekStep"
            value={touchedBackHalf ? -SEEK_STEP_SECONDS : SEEK_STEP_SECONDS}
          />
        ) : (
          <>
            <Gesture type="doubletap" pointer="touch" region="left" action="seekStep" value={-SEEK_STEP_SECONDS} />
            <Gesture type="doubletap" pointer="touch" region="right" action="seekStep" value={SEEK_STEP_SECONDS} />
          </>
        )}
        <SeekIndicator.Root
          aria-hidden="true"
          className="pointer-events-none absolute top-1/2 z-10 flex size-24 -translate-y-1/2 flex-col items-center justify-center gap-1 rounded-full bg-shade/55 font-bold text-[15px] backdrop-blur-[10px] transition-opacity duration-200 data-[direction=backward]:left-[12%] data-[direction=forward]:right-[12%] data-[ending-style]:opacity-0 data-[starting-style]:opacity-0"
        >
          <SeekIndicatorIcon />
          <SeekIndicator.Value />
        </SeekIndicator.Root>

        <div aria-hidden="true" className={cn(scrimClassName, !chromeVisible && 'opacity-0')} />

        {waiting && !failed ? <LoadingSpinner logo={firstLoad ? logo : null} /> : null}
        {failed ? (
          <div className="absolute inset-0 grid place-items-center p-6">
            <div
              role="alert"
              data-interactive
              className="grid max-w-md justify-items-center gap-3 rounded-xl bg-ground-raise/92 px-5 py-4 text-center text-ink-2"
            >
              <p>{t(refusal ? 'playerUcRefused' : 'playerFailed')}</p>
              <button
                type="button"
                onClick={retry}
                className="inline-flex h-10 items-center gap-2 rounded-[9px] bg-brand px-4 font-bold text-[14px] text-brand-ink"
              >
                <RefreshCw className="size-4" aria-hidden="true" />
                {t('playerRetry')}
              </button>
            </div>
          </div>
        ) : null}

        {cueLines.length > 0 ? (
          <div
            aria-live="off"
            className={cn(
              'pointer-events-none absolute inset-x-0 flex flex-col items-center gap-1 px-6 text-center transition-[bottom] duration-300',
            )}
            style={{ bottom: `calc(${Math.max(pictureInset + 16, chromeVisible ? 120 : 48)}px + var(--inset-b))` }}
          >
            {cueLines.map((line, index) => (
              <span
                // biome-ignore lint/suspicious/noArrayIndexKey: a cue's lines have no identity of their own
                key={index}
                className={cn(
                  'whitespace-pre-line rounded-md bg-shade/55 px-3 py-1 font-semibold text-ink leading-snug [text-shadow:0_1px_3px_color-mix(in_srgb,var(--shade)_80%,transparent)]',
                  SUBTITLE_SIZE_CLASSES[preferences.subtitleSize],
                )}
              >
                {line}
              </span>
            ))}
          </div>
        ) : null}

        <div className={cn('transition-opacity duration-300', !chromeVisible && 'pointer-events-none opacity-0')}>
          <TopBar title={title} subtitle={subtitle} backHref={backHref}>
            {live ? (
              <span className="ml-auto inline-flex h-[26px] shrink-0 items-center gap-1.5 rounded-[7px] bg-in-flight/16 px-2.5 font-bold text-[12px] text-in-flight">
                <Download className="size-3.5" strokeWidth={2} aria-hidden="true" />
                {live.progress === null
                  ? t('playerLiveArriving')
                  : t('playerLiveProgress', { percent: Math.floor(live.progress * 100) })}
              </span>
            ) : null}
          </TopBar>

          {failed || waiting ? null : (
            <div className="absolute top-1/2 left-1/2 flex w-max -translate-x-1/2 -translate-y-1/2 items-center gap-8 @[40rem]:gap-14">
              <button
                type="button"
                aria-label={t('playerBack10', { seconds: SEEK_STEP_SECONDS })}
                className={cn(ghostClassName, 'size-16')}
                onClick={() => runCommand({ type: 'seek-by', seconds: -SEEK_STEP_SECONDS })}
              >
                <RotateCcw className="size-[26px]" strokeWidth={1.8} aria-hidden="true" />
              </button>
              <button
                type="button"
                aria-label={playing ? t('playerPause') : t('playerPlay')}
                className={cn(ghostClassName, 'size-[84px] bg-ink/16')}
                onClick={togglePlay}
              >
                {playing ? (
                  <Pause className="size-[34px] fill-current" aria-hidden="true" />
                ) : (
                  <Play className="size-[34px] fill-current" aria-hidden="true" />
                )}
              </button>
              <button
                type="button"
                aria-label={t('playerForward10', { seconds: SEEK_STEP_SECONDS })}
                className={cn(ghostClassName, 'size-16')}
                onClick={() => runCommand({ type: 'seek-by', seconds: SEEK_STEP_SECONDS })}
              >
                <RotateCw className="size-[26px]" strokeWidth={1.8} aria-hidden="true" />
              </button>
            </div>
          )}

          <div
            data-interactive
            className="absolute inset-x-0 bottom-0 pr-[max(1rem,var(--inset-r))] pb-[max(22px,var(--inset-b))] pl-[max(1rem,var(--inset-l))] @[40rem]:pr-[max(1.75rem,var(--inset-r))] @[40rem]:pl-[max(1.75rem,var(--inset-l))]"
          >
            <ScrubBar
              src={src}
              duration={duration}
              share={share}
              buffered={buffered}
              live={Boolean(live)}
              turned={turned}
              framePreview={!live && !mpv && !hls}
              marks={[intro?.end ?? null, nextAt ?? null]}
              onSeek={seekTo}
            />
            <div className="mt-1.5 flex items-center @[40rem]:gap-1.5">
              <ControlButton
                label={playing ? t('playerPause') : t('playerPlay')}
                onClick={togglePlay}
                className="@max-[40rem]:hidden"
              >
                {playing ? (
                  <Pause className="fill-current" aria-hidden="true" />
                ) : (
                  <Play className="fill-current" aria-hidden="true" />
                )}
              </ControlButton>
              {next ? (
                <ControlButton label={t('playerNextEpisode')} onClick={goNext} className="@max-[40rem]:hidden">
                  <SkipForward aria-hidden="true" />
                </ControlButton>
              ) : null}
              <div className="group/volume flex items-center @max-[40rem]:hidden">
                <ControlButton
                  label={muted ? t('playerUnmute') : t('playerMute')}
                  onClick={() => runCommand({ type: 'toggle-mute' })}
                >
                  <VolumeIcon aria-hidden="true" />
                </ControlButton>
                <input
                  type="range"
                  min={0}
                  max={1}
                  step={0.05}
                  value={muted ? 0 : volume}
                  aria-label={t('playerVolume')}
                  onChange={(event) => {
                    const value = store.setVolume(Number(event.target.value))
                    store.setMuted(value === 0)
                  }}
                  className="w-0 accent-[var(--brand)] opacity-0 transition-all duration-200 focus-visible:w-24 focus-visible:opacity-100 group-hover/volume:w-24 group-hover/volume:opacity-100"
                />
              </div>
              <span className="mx-2.5 whitespace-nowrap font-semibold @max-[40rem]:mx-0 text-[14px] tabular-nums">
                {formatClock(time)} <span className="text-ink-2">/ {formatClock(duration)}</span>
              </span>
              <span className="flex-1" />
              <ControlButton
                label={t('playerTracks')}
                pressed={panel === 'tracks'}
                onClick={() => setPanel((open) => (open === 'tracks' ? null : 'tracks'))}
                wide
              >
                <Captions aria-hidden="true" />
                <span className="@max-[40rem]:hidden">{currentSubtitle?.label ?? t('playerSubtitlesOff')}</span>
              </ControlButton>
              {episodes && episodes.length > 0 ? (
                <ControlButton
                  label={t('playerEpisodes')}
                  pressed={panel === 'episodes'}
                  onClick={() => setPanel((open) => (open === 'episodes' ? null : 'episodes'))}
                >
                  <ListVideo aria-hidden="true" />
                </ControlButton>
              ) : null}
              {rateAvailable ? (
                <ControlButton
                  label={t('playerSettings')}
                  pressed={panel === 'settings'}
                  onClick={() => setPanel((open) => (open === 'settings' ? null : 'settings'))}
                >
                  <Settings aria-hidden="true" />
                  {rate !== 1 ? <span className="tabular-nums">{rateLabel(rate)}</span> : null}
                </ControlButton>
              ) : null}
              {remoteAvailable ? (
                <ControlButton
                  label={t('playerRemotePlayback')}
                  pressed={remoteConnected}
                  onClick={() => void store.promptRemotePlayback().catch(() => undefined)}
                  className="@max-[40rem]:hidden"
                >
                  <Cast aria-hidden="true" />
                </ControlButton>
              ) : null}
              {pipAvailable ? (
                <ControlButton
                  label={t('playerPictureInPicture')}
                  className="@max-[40rem]:hidden"
                  onClick={() =>
                    void (
                      store.state.isPictureInPicture ? store.exitPictureInPicture() : store.requestPictureInPicture()
                    ).catch(() => undefined)
                  }
                >
                  <PictureInPicture2 aria-hidden="true" />
                </ControlButton>
              ) : null}
              {toggleTurn ? (
                <ControlButton label={sideways ? t('playerTurnUpright') : t('playerTurnSideways')} onClick={toggleTurn}>
                  <RotateCwSquare aria-hidden="true" />
                </ControlButton>
              ) : null}
              <ControlButton
                label={fullscreen ? t('playerExitFullscreen') : t('playerFullscreen')}
                onClick={toggleFullscreen}
              >
                {fullscreen ? <Minimize aria-hidden="true" /> : <Maximize aria-hidden="true" />}
              </ControlButton>
            </div>
          </div>
        </div>

        {showSkip && intro && !showNext ? (
          <button
            type="button"
            onClick={() => seekTo(intro.end)}
            className="absolute right-[max(1rem,var(--inset-r))] bottom-[calc(118px+var(--inset-b))] flex h-[46px] items-center gap-2 rounded-[10px] border border-ink/25 bg-brand-ink/72 px-5 font-bold text-[15px] backdrop-blur-[12px] transition-colors hover:bg-brand hover:text-brand-ink @[40rem]:right-[max(1.75rem,var(--inset-r))]"
          >
            {t('playerSkipIntro')}
            <ChevronsRight className="size-5" aria-hidden="true" />
          </button>
        ) : null}

        {panel === 'tracks' ? (
          <TracksPanel
            audio={audioTracks}
            text={textTracks}
            selectedText={textTrack}
            onAudio={chooseAudio}
            onText={chooseTextTrack}
          />
        ) : null}
        {panel === 'settings' ? (
          <SettingsPanel
            rate={rate}
            rates={rates}
            onRate={(value) => store.setPlaybackRate(value)}
            subtitleSize={preferences.subtitleSize}
            onSubtitleSize={(size) => updatePreferences({ subtitleSize: size })}
          />
        ) : null}
        {panel === 'episodes' && episodes ? <EpisodesPanel episodes={episodes} /> : null}

        {showNext && next ? (
          <section
            data-interactive
            aria-label={t('playerNextEpisode')}
            className="absolute right-[max(1rem,var(--inset-r))] bottom-[calc(110px+var(--inset-b))] w-[min(380px,calc(100cqw-2rem))] overflow-hidden rounded-[14px] border border-line bg-ground-raise/92 shadow-[0_20px_60px_color-mix(in_srgb,var(--shadow)_60%,transparent)] backdrop-blur-[20px] @[40rem]:right-[max(1.75rem,var(--inset-r))]"
          >
            <div className="relative aspect-video bg-ground-raise [@container(height<500px)]:aspect-auto [@container(height<500px)]:h-1">
              {next.stillUrl ? (
                <img
                  src={next.stillUrl}
                  alt=""
                  className="block size-full object-cover [@container(height<500px)]:hidden"
                />
              ) : null}
              {countdown !== null ? (
                <div className="absolute inset-x-0 bottom-0 h-1 bg-ink/20">
                  <i
                    className="block h-full bg-brand transition-[width] duration-1000 ease-linear"
                    style={{ width: `${(1 - countdown / NEXT_UP_COUNTDOWN_SECONDS) * 100}%` }}
                  />
                </div>
              ) : null}
            </div>
            <div className="px-4 py-3.5">
              <small className="font-bold text-[12px] text-ink-3">
                {countdown !== null
                  ? t('playerNextCountdown', { seconds: Math.max(0, countdown) })
                  : t('playerNextEpisode')}
              </small>
              <b className="mt-1 block text-[15px]">{next.label}</b>
            </div>
            <div className="flex gap-2 px-4 pb-4">
              <button
                type="button"
                onClick={() => setNextDismissed(true)}
                className="flex h-10 flex-1 items-center justify-center rounded-[9px] bg-glass font-bold text-[14px]"
              >
                {t('playerWatchCredits')}
              </button>
              <button
                type="button"
                onClick={goNext}
                className="flex h-10 flex-1 items-center justify-center gap-2 rounded-[9px] bg-brand font-bold text-[14px] text-brand-ink"
              >
                <Play className="size-4 fill-current" aria-hidden="true" />
                {t('playerPlayNext')}
              </button>
            </div>
          </section>
        ) : null}
      </Container>
    </PlayerStage>
  )
}

export function PlayerLoading({
  title,
  subtitle,
  poster,
  logo,
  backHref,
}: {
  title: string
  subtitle?: string
  poster?: string | null
  logo?: string | null
  backHref: string
}) {
  const { turned } = usePhoneTurn()
  return (
    <PlayerStage>
      <div data-theme="dark" className={playerFrameClassName(turned)}>
        {poster ? <img src={poster} alt="" className="absolute inset-0 size-full object-contain" /> : null}
        <div aria-hidden="true" className={scrimClassName} />
        <LoadingSpinner logo={logo} />
        <TopBar title={title} subtitle={subtitle} backHref={backHref} />
      </div>
    </PlayerStage>
  )
}

function LoadingSpinner({ logo }: { logo?: string | null }) {
  const { t } = useTranslation()
  const [brokenLogo, setBrokenLogo] = useState<string | null>(null)
  return (
    <div
      role="status"
      aria-label={t('watchPreparing')}
      className="pointer-events-none absolute inset-0 grid place-items-center p-6"
    >
      {logo && logo !== brokenLogo ? (
        <img
          src={logo}
          alt=""
          onError={() => setBrokenLogo(logo)}
          className="max-h-[min(22cqh,180px)] max-w-[min(60cqw,520px)] animate-pulse object-contain drop-shadow-[0_4px_24px_color-mix(in_srgb,var(--shadow)_50%,transparent)] motion-reduce:animate-none"
        />
      ) : (
        <LoaderCircle className="size-10 animate-spin text-ink-2" aria-hidden="true" />
      )}
    </div>
  )
}

function TopBar({
  title,
  subtitle,
  backHref,
  children,
}: {
  title: string
  subtitle?: string
  backHref: string
  children?: ReactNode
}) {
  const { t } = useTranslation()
  const leaveBack = useLeaveBack()
  return (
    <div
      data-interactive
      className="absolute inset-x-0 top-0 flex items-center gap-4 pt-[max(22px,var(--inset-t))] pr-[max(1rem,var(--inset-r))] pb-[22px] pl-[max(1rem,var(--inset-l))] @[40rem]:pr-[max(1.75rem,var(--inset-r))] @[40rem]:pl-[max(1.75rem,var(--inset-l))]"
    >
      <Link to={backHref} replace onClick={leaveBack} aria-label={t('back')} className={ghostClassName}>
        <ArrowLeft className="size-5" strokeWidth={1.8} aria-hidden="true" />
      </Link>
      <div className="min-w-0">
        <b className="block truncate font-bold text-[17px]">{title}</b>
        {subtitle ? <span className="block truncate text-[14px] text-ink-2">{subtitle}</span> : null}
      </div>
      {children}
    </div>
  )
}

const scrimClassName =
  'pointer-events-none absolute inset-0 bg-[linear-gradient(180deg,color-mix(in_srgb,var(--shade)_65%,transparent),color-mix(in_srgb,var(--shade)_0%,transparent)_22%,color-mix(in_srgb,var(--shade)_0%,transparent)_62%,color-mix(in_srgb,var(--shade)_80%,transparent))] transition-opacity duration-300'

const ghostClassName =
  'grid size-11 shrink-0 place-items-center rounded-full bg-shade/35 backdrop-blur-[10px] transition-colors hover:bg-ink/16 focus-visible:outline-2 focus-visible:outline-brand'

function ControlButton({
  label,
  onClick,
  pressed,
  wide,
  className,
  children,
}: {
  label: string
  onClick: () => void
  pressed?: boolean
  wide?: boolean
  className?: string
  children: ReactNode
}) {
  return (
    <button
      type="button"
      aria-label={label}
      title={label}
      aria-pressed={pressed}
      onClick={onClick}
      className={cn(
        'inline-flex h-10 min-w-10 items-center justify-center gap-2 rounded-[9px] px-2.5 font-semibold text-[14px] transition-colors hover:bg-ink/12 focus-visible:outline-2 focus-visible:outline-brand [&_svg]:size-5',
        pressed && 'bg-ink/14',
        wide && 'px-3',
        className,
      )}
    >
      {children}
    </button>
  )
}

function ScrubBar({
  src,
  duration,
  share,
  buffered,
  live,
  turned,
  framePreview,
  marks,
  onSeek,
}: {
  src: string
  duration: number
  share: number
  buffered: Array<[number, number]>
  live: boolean
  turned: boolean
  framePreview: boolean
  marks: Array<number | null>
  onSeek: (seconds: number) => void
}) {
  const { t } = useTranslation()
  const barRef = useRef<HTMLDivElement>(null)
  const previewRef = useRef<HTMLVideoElement>(null)
  const [hover, setHover] = useState<number | null>(null)
  const [dragging, setDragging] = useState(false)
  const lastPreview = useRef(0)

  const shareAt = (event: ReactPointerEvent) => {
    const rect = barRef.current?.getBoundingClientRect()
    if (!rect || rect.width === 0) return 0
    return clampShare(turned ? (event.clientY - rect.top) / rect.height : (event.clientX - rect.left) / rect.width)
  }

  useEffect(() => {
    if (hover === null || !framePreview || !duration) return
    const now = Date.now()
    if (now - lastPreview.current < 200) return
    lastPreview.current = now
    const preview = previewRef.current
    if (preview) preview.currentTime = hover * duration
  }, [hover, framePreview, duration])

  const markShares = useMemo(
    () =>
      duration ? marks.filter((mark): mark is number => mark !== null).map((mark) => clampShare(mark / duration)) : [],
    [marks, duration],
  )

  return (
    <div
      ref={barRef}
      role="slider"
      tabIndex={0}
      aria-label={t('playerSeek')}
      aria-valuemin={0}
      aria-valuemax={Math.round(duration)}
      aria-valuenow={Math.round(share * duration)}
      aria-valuetext={formatClock(share * duration)}
      className="group/scrub relative flex h-[22px] cursor-pointer touch-none items-center outline-none"
      onPointerMove={(event) => {
        const value = shareAt(event)
        setHover(value)
        if (dragging) onSeek(value * duration)
      }}
      onPointerLeave={() => {
        if (!dragging) setHover(null)
      }}
      onPointerDown={(event) => {
        event.currentTarget.setPointerCapture(event.pointerId)
        setDragging(true)
        onSeek(shareAt(event) * duration)
      }}
      onPointerUp={(event) => {
        event.currentTarget.releasePointerCapture(event.pointerId)
        setDragging(false)
      }}
      onKeyDown={(event) => {
        if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') event.preventDefault()
      }}
    >
      <div className="relative h-1 w-full rounded-sm bg-ink/22 transition-[height] duration-200 group-hover/scrub:h-[7px]">
        {buffered.map(([start, end]) => (
          <div
            key={`${start}-${end}`}
            className={cn('absolute inset-y-0 rounded-sm', live ? 'bg-in-flight/55' : 'bg-ink/38')}
            style={{ left: `${start * 100}%`, width: `${(end - start) * 100}%` }}
          />
        ))}
        <div className="absolute inset-y-0 left-0 rounded-sm bg-brand" style={{ width: `${share * 100}%` }} />
        {markShares.map((mark) => (
          <div key={mark} className="absolute -inset-y-px w-[3px] bg-shade" style={{ left: `${mark * 100}%` }} />
        ))}
        <div
          className="absolute top-1/2 size-3.5 -translate-x-1/2 -translate-y-1/2 rounded-full bg-brand shadow-[0_2px_8px_color-mix(in_srgb,var(--shadow)_50%,transparent)]"
          style={{ left: `${share * 100}%` }}
        />
      </div>
      {hover !== null && duration ? (
        <div
          className="pointer-events-none absolute bottom-[30px] -translate-x-1/2 text-center"
          style={{ left: `clamp(110px, ${hover * 100}%, calc(100% - 110px))` }}
        >
          {framePreview ? (
            <video
              ref={previewRef}
              src={src}
              muted
              preload="metadata"
              tabIndex={-1}
              aria-hidden="true"
              className="block aspect-video w-[208px] rounded-lg border-2 border-ink/85 bg-shade object-cover shadow-[0_10px_30px_color-mix(in_srgb,var(--shadow)_60%,transparent)]"
            />
          ) : null}
          <span className="mt-1.5 inline-block rounded-md bg-shade/60 px-2 py-0.5 font-bold text-[13px] tabular-nums">
            {formatClock(hover * duration)}
          </span>
        </div>
      ) : null}
    </div>
  )
}

function usePictureBottomInset(videoRef: RefObject<HTMLVideoElement | null>): number {
  const [inset, setInset] = useState(0)
  useEffect(() => {
    const element = videoRef.current
    if (!element) return
    const measure = () =>
      setInset(
        pictureBottomInset(
          { width: element.clientWidth, height: element.clientHeight },
          { width: element.videoWidth, height: element.videoHeight },
        ),
      )
    measure()
    element.addEventListener('loadedmetadata', measure)
    element.addEventListener('resize', measure)
    const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(measure)
    observer?.observe(element)
    return () => {
      element.removeEventListener('loadedmetadata', measure)
      element.removeEventListener('resize', measure)
      observer?.disconnect()
    }
  }, [videoRef])
  return inset
}

function SeekIndicatorIcon() {
  return (
    <>
      <RotateCcw className="size-7 [[data-direction=forward]_&]:hidden" strokeWidth={1.8} aria-hidden="true" />
      <RotateCw className="size-7 [[data-direction=backward]_&]:hidden" strokeWidth={1.8} aria-hidden="true" />
    </>
  )
}

function SettingsPanel({
  rate,
  rates,
  onRate,
  subtitleSize,
  onSubtitleSize,
}: {
  rate: number
  rates: readonly number[]
  onRate: (rate: number) => void
  subtitleSize: SubtitleSize
  onSubtitleSize: (size: SubtitleSize) => void
}) {
  const { t } = useTranslation()
  const sizeLabels: Record<SubtitleSize, string> = {
    small: t('playerSubtitleSizeSmall'),
    medium: t('playerSubtitleSizeMedium'),
    large: t('playerSubtitleSizeLarge'),
  }
  return (
    <div
      data-interactive
      className="absolute right-[max(1rem,var(--inset-r))] bottom-[calc(6rem+var(--inset-b))] grid max-h-[60cqh] w-[min(420px,calc(100cqw-2rem))] grid-cols-2 overflow-y-auto rounded-[14px] border border-line bg-ground-raise/92 shadow-[0_20px_60px_color-mix(in_srgb,var(--shadow)_60%,transparent)] backdrop-blur-[20px] @[40rem]:right-[max(1.75rem,var(--inset-r))]"
    >
      <section className="p-4" aria-label={t('playerSpeed')}>
        <h4 className="mb-2 font-bold text-[13px] text-ink-3">{t('playerSpeed')}</h4>
        {rates.map((value) => (
          <TrackOption
            key={value}
            checked={value === rate}
            label={value === 1 ? t('playerSpeedNormal') : rateLabel(value)}
            note={null}
            onSelect={() => onRate(value)}
          />
        ))}
      </section>
      <section className="border-line border-l p-4" aria-label={t('playerSubtitleSize')}>
        <h4 className="mb-2 font-bold text-[13px] text-ink-3">{t('playerSubtitleSize')}</h4>
        {SUBTITLE_SIZES.map((size) => (
          <TrackOption
            key={size}
            checked={size === subtitleSize}
            label={sizeLabels[size]}
            note={null}
            onSelect={() => onSubtitleSize(size)}
          />
        ))}
      </section>
    </div>
  )
}

function TracksPanel({
  audio,
  text,
  selectedText,
  onAudio,
  onText,
}: {
  audio: AudioChoice[]
  text: TrackChoice[]
  selectedText: string
  onAudio: (id: string) => void
  onText: (key: string) => void
}) {
  const { t } = useTranslation()
  const locked = audio.some((track) => track.disabled) || text.some((track) => track.disabled)
  return (
    <div
      data-interactive
      className="absolute right-[max(1rem,var(--inset-r))] bottom-[calc(6rem+var(--inset-b))] grid w-[min(520px,calc(100cqw-2rem))] grid-cols-2 overflow-hidden rounded-[14px] border border-line bg-ground-raise/92 shadow-[0_20px_60px_color-mix(in_srgb,var(--shadow)_60%,transparent)] backdrop-blur-[20px] @[40rem]:right-[max(1.75rem,var(--inset-r))]"
    >
      <section className="max-h-[60cqh] overflow-y-auto p-4" aria-label={t('playerAudio')}>
        <h4 className="mb-2 font-bold text-[13px] text-ink-3">{t('playerAudio')}</h4>
        {audio.length > 0 ? (
          audio.map((track) => (
            <TrackOption
              key={track.id}
              checked={track.enabled}
              label={track.label}
              note={track.note}
              disabled={track.disabled}
              onSelect={() => onAudio(track.id)}
            />
          ))
        ) : (
          <TrackOption checked label={t('playerAudioDefault')} note={null} onSelect={() => undefined} />
        )}
      </section>
      <section className="max-h-[60cqh] overflow-y-auto border-line border-l p-4" aria-label={t('playerSubtitles')}>
        <h4 className="mb-2 font-bold text-[13px] text-ink-3">{t('playerSubtitles')}</h4>
        {text.map((track) => (
          <TrackOption
            key={track.key}
            checked={track.key === selectedText}
            label={track.label}
            note={track.note}
            disabled={track.disabled}
            onSelect={() => onText(track.key)}
          />
        ))}
      </section>
      {locked ? (
        <p className="col-span-2 border-line border-t px-4 py-2.5 text-[12px] text-ink-3">
          {t('playerEmbeddedTracksLocked')}
        </p>
      ) : null}
    </div>
  )
}

function TrackOption({
  checked,
  label,
  note,
  disabled = false,
  onSelect,
}: {
  checked: boolean
  label: string
  note: string | null
  disabled?: boolean
  onSelect: () => void
}) {
  return (
    <button
      type="button"
      role="menuitemradio"
      aria-checked={checked}
      disabled={disabled}
      onClick={onSelect}
      className={cn(
        'flex w-full items-center gap-2.5 rounded-lg px-2.5 py-[9px] text-left text-[14px] text-ink-2 hover:bg-glass',
        checked && 'font-semibold text-ink',
        disabled && 'cursor-default text-ink-3 hover:bg-transparent',
      )}
    >
      <Check className={cn('size-4 shrink-0', !checked && 'opacity-0')} aria-hidden="true" />
      <span className="min-w-0 truncate">{label}</span>
      {note ? <small className="ml-auto shrink-0 text-[12px] text-ink-3">{note}</small> : null}
    </button>
  )
}

function EpisodesPanel({ episodes }: { episodes: readonly EpisodeEntry[] }) {
  const { t } = useTranslation()
  return (
    <nav
      aria-label={t('playerEpisodes')}
      className="absolute right-[max(1rem,var(--inset-r))] bottom-[calc(6rem+var(--inset-b))] max-h-[60cqh] w-[min(380px,calc(100cqw-2rem))] overflow-y-auto rounded-[14px] border border-line bg-ground-raise/92 p-2 shadow-[0_20px_60px_color-mix(in_srgb,var(--shadow)_60%,transparent)] backdrop-blur-[20px] @[40rem]:right-[max(1.75rem,var(--inset-r))]"
    >
      {episodes.map((episode) =>
        episode.href && !episode.current ? (
          <Link
            key={episode.episodeNumber}
            to={episode.href}
            replace
            className="block truncate rounded-lg px-3 py-2.5 text-[14px] text-ink-2 hover:bg-glass hover:text-ink"
          >
            {episode.label}
          </Link>
        ) : (
          <span
            key={episode.episodeNumber}
            aria-current={episode.current ? 'true' : undefined}
            className={cn(
              'block truncate rounded-lg px-3 py-2.5 text-[14px]',
              episode.current ? 'bg-glass font-semibold text-ink' : 'text-ink-3',
            )}
          >
            {episode.label}
          </span>
        ),
      )}
    </nav>
  )
}

const LANGUAGE_ALIASES: Record<string, string> = {
  chi: 'zh',
  zho: 'zh',
  chs: 'zh',
  cht: 'zh',
  eng: 'en',
  jpn: 'ja',
  kor: 'ko',
  fre: 'fr',
  fra: 'fr',
  ger: 'de',
  deu: 'de',
  spa: 'es',
}

export function matchesLanguage(code: string, readerLanguage: string): boolean {
  const normalized = code.toLowerCase().split(/[-_]/)[0] ?? ''
  const base = LANGUAGE_ALIASES[normalized] ?? normalized
  return base !== '' && base === readerLanguage.toLowerCase().split(/[-_]/)[0]
}

function canonicalLanguage(code: string): string {
  const [first, ...rest] = code.split(/[-_]/)
  const normalized = (first ?? '').toLowerCase()
  const base = LANGUAGE_ALIASES[normalized] ?? normalized
  return [base, ...rest].filter(Boolean).join('-')
}

function languageName(code: string, readerLanguage: string): string {
  if (!code || code === 'und') return ''
  try {
    return new Intl.DisplayNames([readerLanguage], { type: 'language' }).of(canonicalLanguage(code)) ?? code
  } catch {
    return code
  }
}
