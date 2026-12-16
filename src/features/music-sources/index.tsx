import type { MusicSourceSummary } from '@shared/types/acquisition'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import dayjs from 'dayjs'
import relativeTime from 'dayjs/plugin/relativeTime'
import { ExternalLink, LoaderCircle, Music2, RefreshCw } from 'lucide-react'
import { useCallback, useState } from 'react'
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
import {
  checkMusicSourceHealth,
  connectMusicSource,
  deleteMusicSource,
  getMusicIndex,
  listMusicSources,
  updateMusicSource,
} from '@/lib/api'
import { queryKeys } from '@/lib/query-keys'
import { cn } from '@/lib/utils'
import { SongSearch } from './song-search'

dayjs.extend(relativeTime)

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
  const platformTitle = usePlatformTitle()
  const index = useQuery({ queryKey: [...queryKeys.musicSources, 'index'], queryFn: getMusicIndex, retry: false })
  const refresh = useCallback(() => queryClient.invalidateQueries({ queryKey: queryKeys.musicSources }), [queryClient])
  const items = sources.data ?? []
  const add = useMutation({
    mutationFn: connectMusicSource,
    onSuccess: async () => {
      await refresh()
      setAddOpen(false)
      toast.success(t('musicSourceConnected'))
    },
  })
  const connected = !index.isError && index.data?.status === 'connected'
  const manage = index.data?.url && (
    <a
      href={index.data.url}
      target="_blank"
      rel="noreferrer"
      className="inline-flex items-center gap-1 text-sm text-ink hover:underline"
    >
      {t('musicIndexManage')} <ExternalLink className="size-4" aria-hidden="true" />
    </a>
  )
  const issue = !index.isLoading && !connected && (
    <p role="alert" className="text-sm text-danger">
      {t(index.data?.status === 'unconfigured' ? 'musicIndexSetup' : 'musicIndexFailed')}
    </p>
  )

  return (
    <main className="mx-auto flex w-full min-w-0 max-w-[1180px] flex-col gap-3.5 px-4 pt-4 pb-14 sm:px-6 lg:px-8">
      <section className="rounded-[14px] bg-glass px-5 py-[18px]">
        <div className="flex flex-wrap items-center gap-3">
          <h2 className="font-semibold text-[15px]">{t('musicIndexTitle')}</h2>
          <span className="min-w-0 truncate text-sm text-ink-3">{index.data?.url}</span>
          {connected && (
            <span className="inline-flex items-center gap-2 text-sm text-ink-2">
              <i className="size-2 rounded-full bg-ready" />
              {t('musicSourceStatus_connected')}
            </span>
          )}
          <div className="ml-auto flex items-center gap-2">
            {manage}
            <Button
              type="button"
              variant="ghost"
              size="icon"
              aria-label={t('checkConnectionOf', { name: t('musicIndexTitle') })}
              disabled={index.isFetching}
              onClick={() => void refresh()}
            >
              <RefreshCw className={cn(index.isFetching && 'animate-spin')} />
            </Button>
          </div>
        </div>
        {issue}
        {connected && <SongSearch />}
      </section>
      <Dialog
        open={addOpen}
        onOpenChange={(open) => {
          setAddOpen(open)
          add.reset()
        }}
      >
        <DialogContent>
          <DialogHeader>
            <DialogTitle>{t('addMusicSource')}</DialogTitle>
            <DialogDescription>{t('addMusicSourceDescription')}</DialogDescription>
          </DialogHeader>
          {issue}
          {manage}
          {index.isLoading && <Skeleton className="h-12 w-full" />}
          {connected &&
            index.data?.sources.map((source) => {
              const added = items.some((item) => item.platform === source.id)
              const title = platformTitle(source.id)
              return (
                <Button
                  key={source.id}
                  type="button"
                  variant="outline"
                  className="justify-between"
                  disabled={added || !source.connected || add.isPending || !sources.data}
                  onClick={() => add.mutate(source.id)}
                >
                  {title === source.id ? source.name : title}
                  <span>
                    {!source.connected ? t('musicIndexDisconnected') : added ? t('musicIndexAdded') : t('connect')}
                  </span>
                </Button>
              )
            })}
          {add.error && (
            <p role="alert" className="text-danger text-sm">
              {add.error.message}
            </p>
          )}
        </DialogContent>
      </Dialog>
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
        <MusicSourceRow key={item.id} item={item} onChanged={refresh} />
      ))}
    </main>
  )
}

function MusicSourceRow({ item, onChanged }: { item: MusicSourceSummary; onChanged: () => Promise<unknown> }) {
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
