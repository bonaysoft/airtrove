import { List, Moon, Pause, Play, RotateCcw, RotateCw, X } from 'lucide-react'
import type { ReactNode } from 'react'
import { useTranslation } from 'react-i18next'
import { Link } from 'react-router'
import { PLAYBACK_RATES, type SleepTimerChoice, useMusicPlayer } from '@/app/providers/music-player'
import { cn } from '@/shared/lib/utils'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuTrigger,
} from '@/shared/ui/dropdown-menu'
import { bookPath, formatLongClock } from './book-format'

const SLEEP_MINUTES = [15, 30, 45, 60] as const

export function BookMiniPlayer() {
  const { t } = useTranslation()
  const player = useMusicPlayer()
  const book = player.book
  if (!book) return null
  const { session, chapter } = book
  const current = session.chapters[chapter]
  const share = player.duration > 0 ? Math.min(1, player.position / player.duration) : 0
  const single = session.parts.length === 1
  const remaining = single && player.duration > 0 ? player.duration - player.position : null
  const caption = [
    session.title,
    t('audiobook'),
    remaining === null
      ? t('bookChapterOf', { chapter: chapter + 1, count: session.chapters.length })
      : t('bookTimeLeft', { time: formatLongClock(remaining / player.rate) }),
  ].join(' · ')

  return (
    <section
      aria-label={t('bookNowListening')}
      className="fixed right-[calc(0.5rem+var(--safe-right))] bottom-[calc(0.5rem+var(--tab-bar))] left-[calc(0.5rem+var(--safe-left))] z-40 grid h-[68px] grid-cols-[auto_minmax(0,1fr)_auto] items-center gap-3 rounded-2xl border border-line bg-[color-mix(in_srgb,var(--ground-raise)_92%,transparent)] pr-2.5 pl-2 shadow-[0_20px_50px_color-mix(in_srgb,var(--shadow)_50%,transparent)] backdrop-blur-[24px] sm:right-[calc(1rem+var(--safe-right))] sm:bottom-[calc(1rem+var(--tab-bar))] sm:left-[calc(1rem+var(--safe-left))] sm:h-[72px] sm:pr-[18px] sm:pl-2.5 md:grid-cols-[auto_minmax(0,260px)_auto_1fr_auto] md:gap-5 lg:left-[248px]"
    >
      <Link to={bookPath(session.bookKey, 'audiobook')} className="shrink-0" aria-label={session.title}>
        {session.coverUrl ? (
          <img src={session.coverUrl} alt="" className="h-[56px] w-10 rounded-[5px] object-cover" />
        ) : (
          <span className="block h-[56px] w-10 rounded-[5px] bg-glass" />
        )}
      </Link>
      <div className="min-w-0">
        <b className="block truncate font-semibold text-[14px] text-ink md:font-bold md:text-[17px] md:leading-tight">
          {current?.title ?? session.title}
        </b>
        <small className="mt-[3px] block truncate text-[12px] text-ink-3">{caption}</small>
      </div>
      <div className="flex items-center gap-1.5">
        <RoundButton label={t('bookBack15')} onClick={() => player.skip(-15)} className="max-sm:hidden">
          <RotateCcw className="size-[18px]" />
        </RoundButton>
        <button
          type="button"
          aria-label={player.playing ? t('musicPause') : t('musicPlay')}
          onClick={player.toggle}
          className="grid size-[42px] place-items-center rounded-full bg-brand text-brand-ink transition hover:brightness-105 focus-visible:outline-2 focus-visible:outline-brand focus-visible:outline-offset-2"
        >
          {player.playing ? (
            <Pause className="size-[18px] fill-current" />
          ) : (
            <Play className="ml-0.5 size-[18px] fill-current" />
          )}
        </button>
        <RoundButton label={t('bookForward30')} onClick={() => player.skip(30)}>
          <RotateCw className="size-[18px]" />
        </RoundButton>
      </div>
      <div className="flex items-center gap-2.5 text-[12px] text-ink-3 tabular-nums max-md:hidden">
        <span>{formatLongClock(player.position)}</span>
        <input
          type="range"
          aria-label={t('musicSeek')}
          min={0}
          max={Math.max(1, Math.round(player.duration))}
          step={1}
          value={Math.round(player.position)}
          onChange={(event) => player.seek(Number(event.target.value))}
          style={{ ['--share' as string]: `${share * 100}%` }}
          className="music-range h-1 flex-1"
        />
        <span>{formatLongClock(player.duration)}</span>
      </div>
      <div className="flex gap-1 max-md:hidden">
        <RateMenu />
        <SleepMenu />
        <ChapterMenu />
        <SquareButton label={t('musicClosePlayer')} onClick={player.close}>
          <X className="size-[18px]" />
        </SquareButton>
      </div>
      <span
        aria-hidden="true"
        className="pointer-events-none absolute inset-x-4 bottom-1 h-0.5 overflow-hidden rounded-full bg-glass md:hidden"
      >
        <span className="block h-full bg-ink-2" style={{ width: `${share * 100}%` }} />
      </span>
    </section>
  )
}

const menuTriggerClassName =
  'grid h-9 min-w-9 place-items-center rounded-[9px] px-1 text-ink-2 transition-colors hover:bg-glass hover:text-ink focus-visible:outline-2 focus-visible:outline-brand'

function RateMenu() {
  const { t } = useTranslation()
  const player = useMusicPlayer()
  return (
    <DropdownMenu>
      <DropdownMenuTrigger
        aria-label={t('bookSpeed')}
        title={t('bookSpeed')}
        className={cn(menuTriggerClassName, 'px-2.5 font-bold text-[13px] tabular-nums')}
      >
        {rateLabel(player.rate)}
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" side="top" className="w-40 p-1.5">
        <p className="px-2 pt-1 pb-2 font-semibold text-[12px] text-ink-3">{t('bookSpeed')}</p>
        <DropdownMenuRadioGroup value={String(player.rate)} onValueChange={(next) => player.setRate(Number(next))}>
          {PLAYBACK_RATES.map((rate) => (
            <DropdownMenuRadioItem
              key={rate}
              value={String(rate)}
              closeOnClick
              className="rounded-lg px-2.5 py-2 text-[14px] tabular-nums"
            >
              {rateLabel(rate)}
            </DropdownMenuRadioItem>
          ))}
        </DropdownMenuRadioGroup>
      </DropdownMenuContent>
    </DropdownMenu>
  )
}

function SleepMenu() {
  const { t } = useTranslation()
  const player = useMusicPlayer()
  const value =
    player.sleep.kind === 'chapter' ? 'chapter' : player.sleep.kind === 'at' ? sleepValue(player.sleep.endsAt) : 'off'
  const label =
    player.sleep.kind === 'at'
      ? t('bookSleepIn', { minutes: Math.max(1, Math.ceil((player.sleep.endsAt - Date.now()) / 60_000)) })
      : player.sleep.kind === 'chapter'
        ? t('bookSleepChapter')
        : t('bookSleep')
  function choose(next: string) {
    const choice: SleepTimerChoice =
      next === 'off'
        ? { kind: 'off' }
        : next === 'chapter'
          ? { kind: 'chapter' }
          : { kind: 'minutes', minutes: Number(next) }
    player.setSleep(choice)
  }
  return (
    <DropdownMenu>
      <DropdownMenuTrigger
        aria-label={label}
        title={label}
        className={cn(menuTriggerClassName, player.sleep.kind !== 'off' && 'text-brand')}
      >
        <Moon className={cn('size-[18px]', player.sleep.kind !== 'off' && 'fill-current')} />
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" side="top" className="w-52 p-1.5">
        <p className="px-2 pt-1 pb-2 font-semibold text-[12px] text-ink-3">{t('bookSleep')}</p>
        <DropdownMenuRadioGroup value={value} onValueChange={(next) => choose(String(next))}>
          <DropdownMenuRadioItem value="off" closeOnClick className="rounded-lg px-2.5 py-2 text-[14px]">
            {t('bookSleepOff')}
          </DropdownMenuRadioItem>
          {SLEEP_MINUTES.map((minutes) => (
            <DropdownMenuRadioItem
              key={minutes}
              value={String(minutes)}
              closeOnClick
              className="rounded-lg px-2.5 py-2 text-[14px]"
            >
              {t('bookSleepMinutes', { count: minutes })}
            </DropdownMenuRadioItem>
          ))}
          <DropdownMenuRadioItem value="chapter" closeOnClick className="rounded-lg px-2.5 py-2 text-[14px]">
            {t('bookSleepChapter')}
          </DropdownMenuRadioItem>
        </DropdownMenuRadioGroup>
      </DropdownMenuContent>
    </DropdownMenu>
  )
}

function ChapterMenu() {
  const { t } = useTranslation()
  const player = useMusicPlayer()
  const book = player.book
  if (!book) return null
  return (
    <DropdownMenu>
      <DropdownMenuTrigger aria-label={t('bookChapters')} title={t('bookChapters')} className={menuTriggerClassName}>
        <List className="size-[18px]" />
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" side="top" className="max-h-[360px] w-[300px] overflow-y-auto p-1.5">
        <p className="px-2 pt-1 pb-2 font-semibold text-[12px] text-ink-3">{t('bookChapters')}</p>
        {book.session.chapters.map((chapter, index) => (
          <button
            // biome-ignore lint/suspicious/noArrayIndexKey: chapters may share a title; their order is their identity
            key={index}
            type="button"
            onClick={() => player.playChapter(index)}
            aria-current={index === book.chapter ? 'true' : undefined}
            className={cn(
              'flex w-full items-center gap-2.5 rounded-lg px-2 py-1.5 text-left text-[13px] text-ink-2 hover:bg-glass hover:text-ink',
              index === book.chapter && 'font-semibold text-ink',
            )}
          >
            <span className="w-6 shrink-0 text-right text-ink-3 tabular-nums">{index + 1}</span>
            <span className="min-w-0 flex-1 truncate">{chapter.title}</span>
          </button>
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  )
}

export function rateLabel(rate: number): string {
  return `${rate}×`
}

function sleepValue(endsAt: number): string {
  const left = (endsAt - Date.now()) / 60_000
  return String(SLEEP_MINUTES.find((minutes) => left <= minutes) ?? SLEEP_MINUTES.at(-1))
}

function RoundButton({
  label,
  onClick,
  className,
  children,
}: {
  label: string
  onClick: () => void
  className?: string
  children: ReactNode
}) {
  return (
    <button
      type="button"
      aria-label={label}
      title={label}
      onClick={onClick}
      className={cn(
        'grid size-9 place-items-center rounded-full text-ink-2 transition-colors hover:text-ink focus-visible:outline-2 focus-visible:outline-brand',
        className,
      )}
    >
      {children}
    </button>
  )
}

function SquareButton({ label, onClick, children }: { label: string; onClick: () => void; children: ReactNode }) {
  return (
    <button type="button" aria-label={label} title={label} onClick={onClick} className={menuTriggerClassName}>
      {children}
    </button>
  )
}
