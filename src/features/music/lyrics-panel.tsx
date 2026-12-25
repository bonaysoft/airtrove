import { type LyricLine, lyricLineAt, parseLyrics } from '@shared/lyrics'
import type { LyricsSource } from '@shared/types/library'
import { X } from 'lucide-react'
import { useEffect, useMemo, useRef } from 'react'
import { useTranslation } from 'react-i18next'
import { useMusicPlayer } from '@/app/providers/music-player'
import { useTrackLyrics } from '@/shared/lib/hooks/use-music-queries'
import { cn } from '@/shared/lib/utils'

const SOURCE_KEYS: Record<LyricsSource, string> = {
  sidecar: 'musicLyricsSourceSidecar',
  tags: 'musicLyricsSourceTags',
  netease: 'musicLyricsSourceNetease',
  qqmusic: 'musicLyricsSourceQqmusic',
  kugou: 'musicLyricsSourceKugou',
  kuwo: 'musicLyricsSourceKuwo',
  lrclib: 'musicLyricsSourceLrclib',
}

function translationsByStart(text: string | undefined): Map<number, string> {
  const lines = text ? parseLyrics(text) : []
  return new Map(lines.flatMap((line) => (line.startMs !== null && line.text ? [[line.startMs, line.text]] : [])))
}

export function LyricsPanel({ onClose }: { onClose: () => void }) {
  const { t } = useTranslation()
  const player = useMusicPlayer()
  const lyrics = useTrackLyrics(player.current?.id ?? null)
  const lines = useMemo<LyricLine[]>(() => (lyrics.data ? parseLyrics(lyrics.data.text) : []), [lyrics.data])
  const translations = useMemo(() => translationsByStart(lyrics.data?.translation), [lyrics.data])
  const synced = lines.some((line) => line.startMs !== null)
  const current = synced ? lyricLineAt(lines, player.position * 1000) : -1
  const currentLine = useRef<HTMLButtonElement | null>(null)

  useEffect(() => {
    if (current >= 0) currentLine.current?.scrollIntoView?.({ block: 'center', behavior: 'smooth' })
  }, [current])

  return (
    <section
      aria-label={t('musicLyrics')}
      className="fixed right-[calc(0.5rem+var(--safe-right))] bottom-[calc(84px+var(--tab-bar))] left-[calc(0.5rem+var(--safe-left))] z-40 flex max-h-[min(60vh,520px,calc(100dvh-100px-var(--tab-bar)-var(--safe-top)))] flex-col rounded-2xl border border-line bg-[color-mix(in_srgb,var(--ground-raise)_94%,transparent)] shadow-[0_20px_50px_color-mix(in_srgb,var(--shadow)_50%,transparent)] backdrop-blur-[24px] sm:right-[calc(1rem+var(--safe-right))] sm:bottom-[calc(100px+var(--tab-bar))] sm:left-auto sm:w-[380px]"
    >
      <header className="flex items-center justify-between gap-3 px-4 pt-3 pb-2">
        <h2 className="truncate font-semibold text-[14px] text-ink">{player.current?.title ?? t('musicLyrics')}</h2>
        <button
          type="button"
          aria-label={t('musicCloseLyrics')}
          title={t('musicCloseLyrics')}
          onClick={onClose}
          className="grid size-8 shrink-0 place-items-center rounded-[9px] text-ink-2 transition-colors hover:bg-glass hover:text-ink"
        >
          <X className="size-4" />
        </button>
      </header>
      <div className="min-h-0 flex-1 overflow-y-auto px-4 pb-3">
        {lyrics.isPending ? (
          <p className="py-6 text-center text-[13px] text-ink-3">{t('musicLyricsLoading')}</p>
        ) : lyrics.isError ? (
          <p className="py-6 text-center text-[13px] text-ink-3">{t('musicLyricsFailed')}</p>
        ) : !lyrics.data ? (
          <p className="py-6 text-center text-[13px] text-ink-3">{t('musicLyricsNone')}</p>
        ) : synced ? (
          <ol className="space-y-1 py-2">
            {lines.map((line, index) => {
              const translation = line.startMs !== null ? translations.get(line.startMs) : undefined
              return (
                <li key={`${line.startMs}:${line.text}`}>
                  <button
                    type="button"
                    ref={index === current ? currentLine : undefined}
                    aria-current={index === current ? 'true' : undefined}
                    onClick={() => line.startMs !== null && player.seek(line.startMs / 1000)}
                    className={cn(
                      'block w-full rounded-lg px-2 py-1 text-left text-[15px] text-ink-3 leading-snug transition-colors hover:bg-glass hover:text-ink-2',
                      index === current && 'font-semibold text-ink',
                    )}
                  >
                    {line.text || '♪'}
                    {translation ? <span className="block text-[12px] text-ink-3">{translation}</span> : null}
                  </button>
                </li>
              )
            })}
          </ol>
        ) : (
          <p className="whitespace-pre-line py-2 text-[14px] text-ink-2 leading-relaxed">
            {lines.map((line) => line.text).join('\n')}
          </p>
        )}
      </div>
      {lyrics.data ? (
        <footer className="border-line border-t px-4 py-2 text-[11px] text-ink-3">
          {t('musicLyricsFrom', { source: t(SOURCE_KEYS[lyrics.data.source]) })}
        </footer>
      ) : null}
    </section>
  )
}
