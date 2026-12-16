import type { MusicSourceSummary } from '@shared/types/acquisition'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import dayjs from 'dayjs'
import relativeTime from 'dayjs/plugin/relativeTime'
import { LoaderCircle, Music2, RefreshCw } from 'lucide-react'
import { type ComponentType, useCallback, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { toast } from 'sonner'
import { ConfirmDeleteButton } from '@/components/confirm-delete-button'
import { dateLocale } from '@/components/requests/request-status'
import { Avatar, AvatarFallback, AvatarImage } from '@/components/ui/avatar'
import { Button } from '@/components/ui/button'
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { Empty, EmptyHeader, EmptyMedia, EmptyTitle } from '@/components/ui/empty'
import { Input } from '@/components/ui/input'
import { Skeleton } from '@/components/ui/skeleton'
import { Switch } from '@/components/ui/switch'
import { findMusicPlatformUiModule } from '@/features/music-platforms/registry'
import { type MusicSignInApi, NeteaseSignIn } from '@/features/music-sign-in/netease'
import {
  checkMusicSourceHealth,
  deleteMusicSource,
  getMusicSourceSignIn,
  listMusicSourcePlatforms,
  listMusicSources,
  startMusicSourceSignIn,
  submitMusicSourceChallengeResponse,
  updateMusicSource,
} from '@/lib/api'
import { queryKeys } from '@/lib/query-keys'
import { cn } from '@/lib/utils'
import { MusicSourceProxyDialog } from './proxy-dialog'
import { QrSignIn } from './qr-sign-in'

dayjs.extend(relativeTime)

type SignInComponent = ComponentType<{ api: MusicSignInApi; active: boolean; onConnected: () => Promise<void> }>

const SIGN_INS: Record<string, SignInComponent> = {
  netease: NeteaseSignIn,
  qqmusic: withQrDescription('qqMusicQrDescription'),
  kugou: withQrDescription('kugouMusicQrDescription'),
  kuwo: withQrDescription('kuwoMusicQrDescription'),
}

function withQrDescription(descriptionKey: string): SignInComponent {
  return function WechatSignIn(props) {
    const { t } = useTranslation()
    return <QrSignIn {...props} description={t(descriptionKey)} />
  }
}

function signInApi(platform: string): MusicSignInApi {
  return {
    key: `music-source-${platform}`,
    start: async (method, input) => {
      const result = await startMusicSourceSignIn(platform, method, input)
      return { attempt: result.attempt, done: Boolean(result.source) }
    },
    get: async (attemptId) => {
      const result = await getMusicSourceSignIn(attemptId)
      return { attempt: result.attempt, done: Boolean(result.source) }
    },
    submit: async (attemptId, input) => {
      const result = await submitMusicSourceChallengeResponse(attemptId, input)
      return { attempt: result.attempt, done: Boolean(result.source) }
    },
  }
}

function usePlatformTitle() {
  const { t } = useTranslation()
  return (platform: string) => {
    const module = findMusicPlatformUiModule(platform)
    return module ? t(module.titleKey) : platform
  }
}

export function MusicSourcesTab({ addOpen, setAddOpen }: { addOpen: boolean; setAddOpen: (open: boolean) => void }) {
  const { t } = useTranslation()
  const queryClient = useQueryClient()
  const sources = useQuery({ queryKey: queryKeys.musicSources, queryFn: async () => (await listMusicSources()).items })
  const [signInPlatform, setSignInPlatform] = useState<string | null>(null)
  const refresh = useCallback(() => queryClient.invalidateQueries({ queryKey: queryKeys.musicSources }), [queryClient])
  const items = sources.data ?? []

  return (
    <main className="mx-auto flex w-full min-w-0 max-w-[1180px] flex-col gap-3.5 px-4 pt-4 pb-14 sm:px-6 lg:px-8">
      <AddMusicSourceDialog
        open={addOpen || signInPlatform !== null}
        platform={signInPlatform}
        onOpenChange={(open) => {
          if (open) return
          setAddOpen(false)
          setSignInPlatform(null)
        }}
        onConnected={async () => {
          await refresh()
          setAddOpen(false)
          setSignInPlatform(null)
          toast.success(t('musicSourceConnected'))
        }}
      />
      {sources.isLoading ? <Skeleton className="h-24 w-full rounded-[14px]" /> : null}
      {sources.isError ? (
        <p className="text-destructive text-sm">
          {sources.error instanceof Error ? sources.error.message : t('musicSourcesLoadFailed')}
        </p>
      ) : null}
      {!sources.isLoading && !sources.isError && items.length === 0 ? (
        <Empty className="min-h-[280px] w-full border">
          <EmptyHeader>
            <EmptyMedia variant="icon">
              <Music2 />
            </EmptyMedia>
            <EmptyTitle>{t('noMusicSources')}</EmptyTitle>
          </EmptyHeader>
          <Button type="button" onClick={() => setAddOpen(true)}>
            {t('addMusicSource')}
          </Button>
        </Empty>
      ) : null}
      {items.map((item) => (
        <MusicSourceRow key={item.id} item={item} onChanged={refresh} onSignIn={setSignInPlatform} />
      ))}
    </main>
  )
}

function MusicSourceRow({
  item,
  onChanged,
  onSignIn,
}: {
  item: MusicSourceSummary
  onChanged: () => Promise<unknown>
  onSignIn: (platform: string) => void
}) {
  const { t, i18n } = useTranslation()
  const platformTitle = usePlatformTitle()
  const title = platformTitle(item.platform)
  const [busy, setBusy] = useState<'enabled' | 'priority' | 'check' | null>(null)
  const [priority, setPriority] = useState(String(item.priority))
  const signedOut = item.status === 'reauth_required'
  const failing = item.status !== 'connected'

  async function run(kind: NonNullable<typeof busy>, work: () => Promise<unknown>, success: string) {
    setBusy(kind)
    try {
      await work()
      await onChanged()
      toast.success(success)
    } catch (error) {
      toast.error(error instanceof Error ? error.message : t('musicSourceUpdateFailed'))
    } finally {
      setBusy(null)
    }
  }

  function savePriority() {
    const value = Math.max(1, Math.min(99, Number(priority) || 1))
    setPriority(String(value))
    if (value === item.priority) return
    void run('priority', () => updateMusicSource(item.id, { priority: value }), t('musicSourceUpdated'))
  }

  const checked = item.healthCheckedAt
    ? t('musicSourceCheckedAt', { when: dayjs(item.healthCheckedAt).locale(dateLocale(i18n.language)).fromNow() })
    : null

  return (
    <section aria-label={title} className="rounded-[14px] bg-glass px-5 py-[18px]">
      <div className="flex flex-wrap items-center gap-3.5">
        <Avatar size="lg">
          {item.avatarUrl ? <AvatarImage src={item.avatarUrl} alt="" referrerPolicy="no-referrer" /> : null}
          <AvatarFallback className="bg-glass-hover text-ink-2">
            <Music2 className="size-[18px]" aria-hidden="true" />
          </AvatarFallback>
        </Avatar>
        <div className="min-w-0 flex-1">
          <b className="block truncate font-semibold text-[15px] text-ink">{title}</b>
          <small className="block truncate text-[13px] text-ink-3">{item.displayName || item.externalAccountId}</small>
        </div>
        <div className="flex shrink-0 flex-wrap items-center gap-3">
          <span
            className={cn('inline-flex items-center gap-[7px] text-[13px] text-ink-2', failing && 'text-danger')}
            title={item.healthMessage ?? undefined}
          >
            <i
              aria-hidden="true"
              className={cn('size-2 rounded-full', failing ? 'bg-danger' : item.enabled ? 'bg-ready' : 'bg-ink-3')}
            />
            {t(`musicSourceStatus_${item.status}`)}
          </span>
          <label
            htmlFor={`music-source-priority-${item.id}`}
            className="inline-flex items-center gap-2 text-[13px] text-ink-2"
          >
            {t('musicSourcePriority')}
            <Input
              id={`music-source-priority-${item.id}`}
              type="number"
              min={1}
              max={99}
              className="h-8 w-16"
              value={priority}
              disabled={busy === 'priority'}
              onChange={(event) => setPriority(event.target.value)}
              onBlur={savePriority}
              onKeyDown={(event) => {
                if (event.key === 'Enter') savePriority()
              }}
            />
          </label>
          <Switch
            aria-label={t('musicSourceEnabledOf', { name: title })}
            checked={item.enabled}
            disabled={busy === 'enabled'}
            onCheckedChange={(enabled) =>
              void run('enabled', () => updateMusicSource(item.id, { enabled }), t('musicSourceUpdated'))
            }
          />
          <Button
            type="button"
            variant="ghost"
            size="icon"
            aria-label={t('checkConnectionOf', { name: title })}
            disabled={busy === 'check'}
            onClick={() => void run('check', () => checkMusicSourceHealth(item.id), t('musicSourceChecked'))}
          >
            {busy === 'check' ? <LoaderCircle className="animate-spin" /> : <RefreshCw />}
          </Button>
        </div>
      </div>
      <div className="mt-3 flex flex-wrap items-center justify-between gap-3 text-[12.5px] text-ink-3">
        <span className={cn(failing && 'text-danger')}>
          {[signedOut ? t('musicSourceSignInAgainHint') : item.healthMessage, checked].filter(Boolean).join(' · ') ||
            t('musicSourceServesEveryone')}
        </span>
        <div className="flex items-center gap-2">
          {findMusicPlatformUiModule(item.platform)?.proxy ? (
            <MusicSourceProxyDialog item={item} title={title} />
          ) : null}
          {SIGN_INS[item.platform] ? (
            <Button
              type="button"
              variant={signedOut ? 'default' : 'outline'}
              size="sm"
              onClick={() => onSignIn(item.platform)}
            >
              {t('musicSourceSignInAgain')}
            </Button>
          ) : null}
          <ConfirmDeleteButton
            label={t('removeMusicSource')}
            title={t('removeMusicSourceTitle', { name: title })}
            description={t('removeMusicSourceDescription')}
            triggerClassName="inline-flex h-8 items-center rounded-md px-3 font-medium text-[13px] text-danger hover:bg-glass-hover"
            onConfirm={async () => {
              await deleteMusicSource(item.id)
              await onChanged()
              toast.success(t('musicSourceRemoved'))
            }}
          />
        </div>
      </div>
    </section>
  )
}

function AddMusicSourceDialog({
  open,
  platform,
  onOpenChange,
  onConnected,
}: {
  open: boolean
  platform: string | null
  onOpenChange: (open: boolean) => void
  onConnected: () => Promise<void>
}) {
  const { t } = useTranslation()
  const platformTitle = usePlatformTitle()
  const [chosen, setChosen] = useState<string | null>(null)
  const platforms = useQuery({
    queryKey: [...queryKeys.musicSources, 'platforms'] as const,
    queryFn: async () => (await listMusicSourcePlatforms()).items,
    enabled: open,
  })
  const selected = platform ?? chosen
  const SignIn = selected ? SIGN_INS[selected] : undefined

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!next) setChosen(null)
        onOpenChange(next)
      }}
    >
      <DialogContent className="sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>{selected ? platformTitle(selected) : t('addMusicSource')}</DialogTitle>
          <DialogDescription>
            {selected ? t('musicSourceSignInDescription') : t('addMusicSourceDescription')}
          </DialogDescription>
        </DialogHeader>
        {selected && SignIn ? (
          <SignIn
            api={signInApi(selected)}
            active={open}
            onConnected={async () => {
              setChosen(null)
              await onConnected()
            }}
          />
        ) : (
          <div className="flex flex-col gap-2">
            {platforms.isLoading ? <Skeleton className="h-14 w-full" /> : null}
            {platforms.data
              ?.filter((item) => SIGN_INS[item.platform])
              .map((item) => {
                const module = findMusicPlatformUiModule(item.platform)
                const Icon = module?.Icon ?? Music2
                return (
                  <button
                    key={item.platform}
                    type="button"
                    className="flex items-center gap-3 rounded-lg border p-3 text-left hover:bg-glass-hover"
                    onClick={() => setChosen(item.platform)}
                  >
                    <Icon className="size-5 text-ink-2" aria-hidden="true" />
                    <span className="min-w-0 flex-1">
                      <b className="block font-medium text-sm">{platformTitle(item.platform)}</b>
                      <small className="block text-muted-foreground text-xs">{t('musicSourcePaidAccountHint')}</small>
                    </span>
                  </button>
                )
              })}
          </div>
        )}
      </DialogContent>
    </Dialog>
  )
}
