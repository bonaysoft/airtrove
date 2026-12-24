import { resolveStorageDirectories } from '@shared/download-metadata'
import {
  STORAGE_DIRECTORY_KEYS,
  type StorageDirectoryKey,
  type StorageRouting,
  type StorageRoutingInput,
  type StorageSummary,
} from '@shared/types/storage'
import { useMutation, useQueryClient } from '@tanstack/react-query'
import { BookOpen, Film, Folder, Headphones, Music, Tv } from 'lucide-react'
import type { ComponentType } from 'react'
import { useTranslation } from 'react-i18next'
import { toast } from 'sonner'
import { AdminGlyph, GlyphTile } from '@/features/admin/admin-glyphs'
import { AdminSection, adminCardClass, DotLabel } from '@/features/admin/admin-ui'
import { updateStorageRouting } from '@/shared/api'
import { useStorageRouting } from '@/shared/lib/hooks/use-storage-queries'
import { queryKeys } from '@/shared/lib/query-keys'
import { cn } from '@/shared/lib/utils'
import { Select, SelectContent, SelectGroup, SelectItem, SelectTrigger, SelectValue } from '@/shared/ui/select'
import { Skeleton } from '@/shared/ui/skeleton'

const FOLLOW_DEFAULT = '__default__'

interface RoutingRowMeta {
  key: StorageDirectoryKey
  labelKey: string
  descKey: string
  icon: ComponentType<{ className?: string }>
}

const ROUTING_ROWS: readonly RoutingRowMeta[] = [
  { key: 'movie', labelKey: 'storageDirectoryMovie', descKey: 'storageRoutingMovieDesc', icon: Film },
  { key: 'tv', labelKey: 'storageDirectoryTv', descKey: 'storageRoutingTvDesc', icon: Tv },
  { key: 'music', labelKey: 'storageDirectoryMusic', descKey: 'storageRoutingMusicDesc', icon: Music },
  { key: 'ebook', labelKey: 'storageDirectoryEbook', descKey: 'storageRoutingEbookDesc', icon: BookOpen },
  { key: 'audiobook', labelKey: 'storageDirectoryAudiobook', descKey: 'storageRoutingAudiobookDesc', icon: Headphones },
]

function targetPathPreview(storage: StorageSummary | undefined, key: StorageDirectoryKey): string | null {
  if (!storage) return null
  const dir = resolveStorageDirectories(storage.directories)[key]
  const prefix = storage.kind === 'google_drive' ? '' : (storage.prefix?.trim().replace(/^\/+|\/+$/gu, '') ?? '')
  return prefix ? `/${prefix}/${dir}/...` : `/${dir}/...`
}

export function StorageRoutingTab({
  storages,
  loadingStorages,
}: {
  storages: StorageSummary[]
  loadingStorages: boolean
}) {
  const { t } = useTranslation()
  const queryClient = useQueryClient()
  const routingQuery = useStorageRouting()
  const routing = routingQuery.data ?? {}

  const enabledStorages = storages.filter((item) => item.isEnabled)
  const defaultStorage = enabledStorages.find((item) => item.isDefault) ?? enabledStorages[0]
  const byId = new Map(storages.map((item) => [item.id, item]))

  const save = useMutation({
    mutationFn: (next: StorageRoutingInput) => updateStorageRouting(next),
    onSuccess: (saved) => {
      queryClient.setQueryData<StorageRouting>(queryKeys.storageRouting, saved)
      toast.success(t('storageRoutingSaved'))
    },
    onError: (error) => {
      toast.error(error instanceof Error ? error.message : t('storageRoutingSaveFailed'))
    },
  })

  function handleSelect(key: StorageDirectoryKey, value: string) {
    const next: StorageRoutingInput = {}
    for (const k of STORAGE_DIRECTORY_KEYS) {
      if (k === key) {
        next[k] = value === FOLLOW_DEFAULT ? null : value
      } else if (routing[k]) {
        const existing = byId.get(routing[k])
        if (existing?.isEnabled) next[k] = existing.id
      }
    }
    save.mutate(next)
  }

  return (
    <AdminSection title={t('storageRoutingTitle')} summary={t('storageRoutingSubtitle')}>
      {loadingStorages || routingQuery.isLoading ? (
        <Skeleton className="h-[320px] rounded-2xl" />
      ) : enabledStorages.length === 0 ? (
        <div className={cn(adminCardClass, 'flex flex-col items-start gap-3 sm:flex-row sm:items-center')}>
          <GlyphTile name="db" />
          <div className="min-w-0 flex-1">
            <b className="block font-semibold text-[16px] text-ink">{t('storageRoutingNoEnabledTitle')}</b>
            <p className="mt-1 text-[13px] text-ink-3 leading-normal">{t('storageRoutingNoEnabledDesc')}</p>
          </div>
        </div>
      ) : (
        <div className={cn(adminCardClass, 'divide-y divide-line p-0')}>
          {ROUTING_ROWS.map(({ key, labelKey, descKey, icon: Icon }) => {
            const configuredId = routing[key]
            const configured = configuredId ? byId.get(configuredId) : undefined
            const stale = Boolean(configuredId && !configured?.isEnabled)
            const effective = configured?.isEnabled ? configured : defaultStorage
            const selectValue = configured?.isEnabled ? configured.id : FOLLOW_DEFAULT
            const preview = targetPathPreview(effective, key)
            const defaultLabel = defaultStorage
              ? t('storageRoutingFollowDefaultNamed', { name: defaultStorage.name })
              : t('storageRoutingFollowDefault')

            return (
              <div key={key} className="flex flex-col gap-3 px-5 py-4 sm:flex-row sm:items-center sm:justify-between">
                <div className="flex min-w-0 flex-1 items-start gap-3.5">
                  <span className="grid size-10 shrink-0 place-items-center rounded-xl border border-line bg-glass text-ink-2">
                    <Icon className="size-4.5" />
                  </span>
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <b className="font-semibold text-[15px] text-ink">{t(labelKey)}</b>
                      {stale ? <DotLabel tone="warn">{t('storageRoutingStaleFallback')}</DotLabel> : null}
                    </div>
                    <p className="mt-0.5 text-[12px] text-ink-3">{t(descKey)}</p>
                    {effective && preview ? (
                      <div className="mt-1.5 inline-flex max-w-full items-center gap-1.5 rounded-md bg-glass px-2 py-0.5 font-mono text-[11px] text-ink-2">
                        <Folder className="size-3 shrink-0 text-ink-3" aria-hidden="true" />
                        <span className="truncate">{`${effective.name} › ${preview}`}</span>
                      </div>
                    ) : null}
                  </div>
                </div>

                <div className="w-full shrink-0 sm:w-64">
                  <Select
                    value={selectValue}
                    disabled={save.isPending}
                    onValueChange={(value) => {
                      if (value) handleSelect(key, value)
                    }}
                  >
                    <SelectTrigger aria-label={t(labelKey)} className="w-full">
                      <SelectValue>
                        {selectValue === FOLLOW_DEFAULT ? defaultLabel : (configured?.name ?? defaultLabel)}
                      </SelectValue>
                    </SelectTrigger>
                    <SelectContent>
                      <SelectGroup>
                        <SelectItem value={FOLLOW_DEFAULT}>{defaultLabel}</SelectItem>
                        {enabledStorages.map((storage) => (
                          <SelectItem key={storage.id} value={storage.id}>
                            {storage.name}
                          </SelectItem>
                        ))}
                      </SelectGroup>
                    </SelectContent>
                  </Select>
                </div>
              </div>
            )
          })}
          {routingQuery.isError ? (
            <div className="flex items-center gap-2 px-5 py-3 text-[13px] text-danger">
              <AdminGlyph name="alert" className="text-danger" />
              <span>{routingQuery.error instanceof Error ? routingQuery.error.message : t('storagesLoadFailed')}</span>
            </div>
          ) : null}
        </div>
      )}
    </AdminSection>
  )
}
