import type { PlayerKind } from '@shared/types/library'
import type { PlaybackState } from '@shared/types/shelf'
import type { MediaVersion } from '@shared/types/views'
import { Check, ChevronDown, Copy, ExternalLink, MonitorSmartphone, Play } from 'lucide-react'
import { type ReactNode, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { Link } from 'react-router'
import { toast } from 'sonner'
import { usePlayAddress } from '@/shared/lib/hooks/use-availability-queries'
import { usePlayerPreferences, useSetDefaultPlayer } from '@/shared/lib/hooks/use-playback-queries'
import { desktopContext } from '@/shared/lib/jellyfin-desktop'
import {
  canResume,
  effectivePlayer,
  externalPlayerUrl,
  isAppleMobile,
  PLAYER_NAMES,
  PLAYERS,
  timeLeft,
} from '@/shared/lib/players'
import { cn } from '@/shared/lib/utils'
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/shared/ui/dialog'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/shared/ui/dropdown-menu'

const splitClassName =
  'inline-flex h-[52px] min-w-0 items-center justify-center gap-2.5 rounded-l-xl px-6 font-bold text-[17px] leading-none whitespace-nowrap transition max-sm:flex-1 max-sm:px-3.5 sm:pr-[26px]'
const brandClassName =
  'bg-brand text-brand-ink hover:brightness-105 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-brand'

export function PlaySplit({
  version,
  webPlayable,
  watchHref,
  playback,
  label: subject,
}: {
  version: MediaVersion
  webPlayable: boolean
  watchHref: string
  playback: PlaybackState | undefined
  label?: string
}) {
  const { t } = useTranslation()
  const preferences = usePlayerPreferences()
  const setDefault = useSetDefaultPlayer()
  const player = effectivePlayer(preferences.data?.defaultPlayer, webPlayable)
  const external = player !== 'web'
  const address = usePlayAddress(version.id)
  const [devicesOpen, setDevicesOpen] = useState(false)

  const resume =
    playback && canResume(playback.positionSeconds, playback.durationSeconds) ? playback.positionSeconds : null
  const label = primaryLabel(t, player, resume, playback?.durationSeconds ?? null, subject)
  const icon = external ? (
    <ExternalLink className="size-5 shrink-0" strokeWidth={2} aria-hidden="true" />
  ) : (
    <Play className="size-5 shrink-0 fill-current" aria-hidden="true" />
  )

  const copyAddress = async (hint?: string) => {
    if (!address.data) {
      toast.error(t('titlePlayExternalFailed'))
      return
    }
    try {
      await navigator.clipboard.writeText(address.data.url)
      toast.success(hint ?? t('playAddressCopied'))
    } catch {
      toast.error(t('playAddressCopyFailed'))
    }
  }

  let primary: ReactNode
  if (!external) {
    primary = (
      <Link to={watchHref} className={cn(splitClassName, brandClassName)}>
        {icon}
        <span className="truncate tabular-nums">{label}</span>
      </Link>
    )
  } else {
    const href = address.data
      ? externalPlayerUrl(player, address.data.url, {
          positionSeconds: resume ?? undefined,
          appleMobile: isAppleMobile(),
        })
      : null
    if (!address.data) {
      primary = (
        <span
          aria-disabled="true"
          title={address.error ? t('titlePlayExternalFailed') : undefined}
          className={cn(splitClassName, brandClassName, 'cursor-default opacity-70')}
        >
          {icon}
          <span className="truncate tabular-nums">{label}</span>
        </span>
      )
    } else if (href) {
      primary = (
        <a href={href} title={t('titlePlayExternalHint')} className={cn(splitClassName, brandClassName)}>
          {icon}
          <span className="truncate tabular-nums">{label}</span>
        </a>
      )
    } else {
      primary = (
        <button
          type="button"
          onClick={() => void copyAddress(t('playVlcCopied'))}
          className={cn(splitClassName, brandClassName)}
        >
          {icon}
          <span className="truncate tabular-nums">{label}</span>
        </button>
      )
    }
  }

  return (
    <div className="flex min-w-0 max-sm:flex-1">
      {primary}
      <DropdownMenu>
        <DropdownMenuTrigger
          render={
            <button
              type="button"
              aria-label={t('playerChoose')}
              title={t('playerChoose')}
              className="grid h-[52px] w-11 shrink-0 place-items-center rounded-r-xl border-brand-ink/20 border-l bg-brand text-brand-ink transition hover:brightness-105 focus-visible:outline-2 focus-visible:outline-brand"
            >
              <ChevronDown className="size-5" strokeWidth={2} aria-hidden="true" />
            </button>
          }
        />
        <DropdownMenuContent align="start" sideOffset={8} className="w-[300px] rounded-xl p-1.5">
          <DropdownMenuGroup>
            <DropdownMenuRadioGroup value={player} onValueChange={(value) => setDefault.mutate(value as PlayerKind)}>
              {PLAYERS.map((kind) => {
                const disabled = kind === 'web' && !webPlayable
                return (
                  <DropdownMenuRadioItem
                    key={kind}
                    value={kind}
                    disabled={disabled}
                    closeOnClick
                    className="gap-2.5 rounded-lg px-2.5 py-2.5 pr-9 text-[14px] data-disabled:opacity-60"
                  >
                    {kind === 'web' ? (
                      <Play className="size-4" strokeWidth={1.8} aria-hidden="true" />
                    ) : (
                      <ExternalLink className="size-4" strokeWidth={1.8} aria-hidden="true" />
                    )}
                    {kind === 'web'
                      ? t('playerWeb', { context: desktopContext() })
                      : t('titlePlayIn', { player: PLAYER_NAMES[kind] })}
                    {disabled ? (
                      <small className="ml-auto text-[12px] text-ink-3">{t('playerWebUnsupported')}</small>
                    ) : null}
                  </DropdownMenuRadioItem>
                )
              })}
            </DropdownMenuRadioGroup>
          </DropdownMenuGroup>
          <DropdownMenuSeparator />
          <DropdownMenuItem
            className="gap-2.5 rounded-lg px-2.5 py-2.5 text-[14px]"
            disabled={!address.data}
            onClick={() => void copyAddress()}
          >
            <Copy strokeWidth={1.8} aria-hidden="true" />
            {t('playAddressCopy')}
          </DropdownMenuItem>
          <DropdownMenuItem
            className="gap-2.5 rounded-lg px-2.5 py-2.5 text-[14px]"
            onClick={() => setDevicesOpen(true)}
          >
            <MonitorSmartphone strokeWidth={1.8} aria-hidden="true" />
            {t('playOtherDevices')}
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
      <OtherDevicesDialog open={devicesOpen} onOpenChange={setDevicesOpen} />
    </div>
  )
}

function primaryLabel(
  t: (key: string, options?: Record<string, unknown>) => string,
  player: PlayerKind,
  resumeAt: number | null,
  durationSeconds: number | null,
  subject?: string,
): string {
  const name = player === 'web' ? null : PLAYER_NAMES[player]
  if (subject) return name ? `${subject} · ${name}` : subject
  if (resumeAt !== null) {
    const left = durationSeconds ? timeLeft(resumeAt, durationSeconds) : null
    const resume = left
      ? t('playResumeLeft', { left: left.hours ? t('timeHoursMinutes', left) : t('timeMinutes', left) })
      : t('playResume')
    return name ? `${resume} · ${name}` : resume
  }
  return name ? t('titlePlayIn', { player: name }) : t('titlePlay')
}

function OtherDevicesDialog({ open, onOpenChange }: { open: boolean; onOpenChange: (open: boolean) => void }) {
  const { t } = useTranslation()
  const server = `${window.location.origin}/jellyfin`
  const steps = [t('otherDevicesInfuse', { server }), t('otherDevicesJellyfin', { server }), t('otherDevicesStremio')]
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="rounded-2xl p-6 sm:max-w-[460px]">
        <DialogHeader>
          <DialogTitle className="font-bold text-[18px]">{t('otherDevicesTitle')}</DialogTitle>
          <DialogDescription className="text-[14px] text-ink-2 leading-relaxed">
            {t('otherDevicesIntro')}
          </DialogDescription>
        </DialogHeader>
        <ul className="grid gap-3 text-[14px] text-ink-2 leading-relaxed">
          {steps.map((step) => (
            <li key={step} className="flex gap-2.5">
              <Check className="mt-0.5 size-4 shrink-0 text-ink-3" aria-hidden="true" />
              <span>{step}</span>
            </li>
          ))}
        </ul>
        <Link
          to="/settings"
          onClick={() => onOpenChange(false)}
          className="inline-flex h-10 items-center justify-center rounded-lg bg-glass-hover px-4 font-semibold text-[14px] text-ink"
        >
          {t('otherDevicesSettings')}
        </Link>
      </DialogContent>
    </Dialog>
  )
}
