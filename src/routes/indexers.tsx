import {
  ADDON_CONFIG_PREFIX,
  ADDON_TRUSTED_OPTION,
  type IndexerActivity,
  type IndexerDetails,
  type IndexerSummary,
} from '@shared/types/acquisition'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import dayjs from 'dayjs'
import relativeTime from 'dayjs/plugin/relativeTime'
import { Database, Ellipsis, LoaderCircle, Plus, RefreshCw, Search, Server } from 'lucide-react'
import type { FormEvent } from 'react'
import { useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { useLocation, useSearchParams } from 'react-router'
import { toast } from 'sonner'
import { PageHeader, SegmentedLinks, ToolbarSpacer } from '@/app/app-shell/page-header'
import {
  emptyIndexerForm,
  formatIndexerKind,
  IndexerForm,
  type IndexerFormState,
  toIndexerInput,
} from '@/features/admin/indexer-form'
import { useProGate } from '@/features/license/pro-gate'
import { dateLocale } from '@/features/requests/request-status'
import { RulesTab } from '@/routes/indexing-rules'
import {
  checkIndexerHealth,
  createIndexer,
  deleteIndexer,
  getIndexer,
  listIndexerActivity,
  updateIndexer,
} from '@/shared/api'
import { useIndexers } from '@/shared/lib/hooks/use-admin-queries'
import { queryKeys } from '@/shared/lib/query-keys'
import { cn } from '@/shared/lib/utils'
import { Badge } from '@/shared/ui/badge'
import { Button } from '@/shared/ui/button'
import { ConfirmDeleteButton } from '@/shared/ui/confirm-delete-button'
import { Empty, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from '@/shared/ui/empty'
import { Separator } from '@/shared/ui/separator'
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from '@/shared/ui/sheet'
import { Skeleton } from '@/shared/ui/skeleton'
import { Switch } from '@/shared/ui/switch'

dayjs.extend(relativeTime)

const HISTORY_TICKS = 48
const TICK_MS = 30 * 60_000

export function IndexersPage() {
  const { t } = useTranslation()
  const [searchParams] = useSearchParams()
  const location = useLocation()
  const tabParam = searchParams.get('tab')
  const tab = tabParam === 'rules' ? tabParam : 'list'
  const [createOpen, setCreateOpen] = useState(false)
  const gate = useProGate()
  const openCreate = (open: boolean) => {
    if (open && !gate.allowsMore('indexers')) return
    setCreateOpen(open)
  }
  return (
    <>
      {gate.dialog}
      <PageHeader
        title={t('navAdminIndexers')}
        back="/settings"
        toolbar={
          <>
            <SegmentedLinks
              label={t('indexingTabs')}
              items={[
                { to: location.pathname, label: t('indexingTabIndexers'), active: tab === 'list' },
                { to: `${location.pathname}?tab=rules`, label: t('indexingTabRules'), active: tab === 'rules' },
              ]}
            />
            <ToolbarSpacer />
            {tab === 'list' ? (
              <button
                type="button"
                className="inline-flex h-[34px] shrink-0 items-center gap-1.5 rounded-[10px] bg-glass px-3 font-medium text-[14px] text-ink hover:bg-glass-hover"
                onClick={() => openCreate(true)}
              >
                <Plus className="size-4" aria-hidden="true" />
                {t('addIndexer')}
              </button>
            ) : null}
          </>
        }
      />
      {tab === 'rules' ? (
        <RulesTab />
      ) : (
        <IndexersTab createOpen={createOpen} setCreateOpen={openCreate} onProRequired={gate.explains} />
      )}
    </>
  )
}

function IndexersTab({
  createOpen,
  setCreateOpen,
  onProRequired,
}: {
  createOpen: boolean
  setCreateOpen: (open: boolean) => void
  onProRequired: (error: unknown) => boolean
}) {
  const { t } = useTranslation()
  const queryClient = useQueryClient()
  const indexers = useIndexers()
  const activity = useQuery({
    queryKey: [...queryKeys.indexers, 'activity'] as const,
    queryFn: listIndexerActivity,
    refetchInterval: TICK_MS,
  })
  const items = indexers.data ?? []
  const loading = indexers.isLoading
  const [saving, setSaving] = useState(false)
  const [editOpen, setEditOpen] = useState(false)
  const [editing, setEditing] = useState(false)
  const [selectedId, setSelectedId] = useState<string | null>(null)
  const [checkingId, setCheckingId] = useState<string | null>(null)
  const [togglingId, setTogglingId] = useState<string | null>(null)
  const [createForm, setCreateForm] = useState<IndexerFormState>(emptyIndexerForm)
  const [editForm, setEditForm] = useState<IndexerFormState>(emptyIndexerForm)

  useEffect(() => {
    if (indexers.error) {
      toast.error(indexers.error instanceof Error ? indexers.error.message : t('indexersLoadFailed'))
    }
  }, [indexers.error, t])

  async function handleCreate(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (createForm.kind === 'anynab' && !createForm.addon) return
    setSaving(true)
    try {
      await createIndexer(toIndexerInput(createForm))
      setCreateForm(emptyIndexerForm)
      await queryClient.invalidateQueries({ queryKey: queryKeys.indexers })
      setCreateOpen(false)
      toast.success(t('indexerCreated'))
    } catch (error) {
      if (onProRequired(error)) {
        setCreateOpen(false)
        return
      }
      toast.error(error instanceof Error ? error.message : t('indexerCreateFailed'))
    } finally {
      setSaving(false)
    }
  }

  async function handleUpdate(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (!selectedId || (editForm.kind === 'anynab' && !editForm.addon)) return
    setSaving(true)
    try {
      const payload = await updateIndexer(selectedId, toIndexerInput(editForm))
      queryClient.setQueryData<IndexerSummary[]>(queryKeys.indexers, (current = []) =>
        current.map((item) => (item.id === payload.id ? payload : item)),
      )
      setEditOpen(false)
      toast.success(t('indexerUpdated'))
    } catch (error) {
      toast.error(error instanceof Error ? error.message : t('indexerUpdateFailed'))
    } finally {
      setSaving(false)
    }
  }

  async function handleToggleEnabled(item: IndexerSummary, enabled: boolean) {
    setTogglingId(item.id)
    try {
      const payload = await updateIndexer(item.id, { enabled })
      queryClient.setQueryData<IndexerSummary[]>(queryKeys.indexers, (current = []) =>
        current.map((entry) => (entry.id === payload.id ? payload : entry)),
      )
      toast.success(t('indexerUpdated'))
    } catch (error) {
      toast.error(error instanceof Error ? error.message : t('indexerUpdateFailed'))
    } finally {
      setTogglingId(null)
    }
  }

  async function handleDeleteSelected() {
    if (!selectedId) return
    try {
      await deleteIndexer(selectedId)
      queryClient.setQueryData<IndexerSummary[]>(queryKeys.indexers, (current = []) =>
        current.filter((item) => item.id !== selectedId),
      )
      setEditOpen(false)
      setSelectedId(null)
      toast.success(t('indexerDeleted'))
    } catch (error) {
      toast.error(error instanceof Error ? error.message : t('indexerDeleteFailed'))
    }
  }

  async function handleHealthCheck(id: string) {
    setCheckingId(id)
    try {
      const payload = await checkIndexerHealth(id)
      queryClient.setQueryData<IndexerSummary[]>(queryKeys.indexers, (current = []) =>
        current.map((item) =>
          item.id === id
            ? {
                ...item,
                healthStatus: payload.status,
                healthMessage: payload.message,
                healthCheckedAt: payload.checkedAt,
              }
            : item,
        ),
      )
      await queryClient.invalidateQueries({ queryKey: [...queryKeys.indexers, 'activity'] })
      toast.success(t('indexerHealthChecked'))
    } catch (error) {
      toast.error(error instanceof Error ? error.message : t('indexerHealthCheckFailed'))
    } finally {
      setCheckingId(null)
    }
  }

  async function openEdit(item: IndexerSummary) {
    setSelectedId(item.id)
    setEditOpen(true)
    setEditing(true)
    setEditForm(fromSummary(item))
    try {
      const payload = await getIndexer(item.id)
      setEditForm(fromDetails(payload))
    } catch (error) {
      toast.error(error instanceof Error ? error.message : t('indexersLoadFailed'))
    } finally {
      setEditing(false)
    }
  }

  return (
    <main className="mx-auto flex w-full min-w-0 max-w-[1180px] flex-col gap-3.5 px-4 pt-4 pb-14 sm:px-6 lg:px-8">
      <Sheet open={createOpen} onOpenChange={setCreateOpen}>
        <SheetContent side="right" className="w-full overflow-y-auto sm:max-w-xl">
          <SheetHeader>
            <SheetTitle>{t('addIndexer')}</SheetTitle>
            <SheetDescription>{t('addIndexerDescription')}</SheetDescription>
          </SheetHeader>
          <IndexerForm
            form={createForm}
            saving={saving}
            allowKindChange
            submitLabel={t('addIndexer')}
            onChange={setCreateForm}
            onSubmit={handleCreate}
          />
        </SheetContent>
      </Sheet>

      <Sheet
        open={editOpen}
        onOpenChange={(open) => {
          setEditOpen(open)
          if (!open) setSelectedId(null)
        }}
      >
        <SheetContent side="right" className="w-full overflow-y-auto sm:max-w-xl">
          <SheetHeader>
            <SheetTitle>{t('editIndexer')}</SheetTitle>
            <SheetDescription>{t('editIndexerDescription')}</SheetDescription>
          </SheetHeader>
          {editing ? (
            <div className="flex flex-col gap-3 p-4">
              <Skeleton className="h-8 w-full" />
              <Skeleton className="h-8 w-full" />
              <Skeleton className="h-8 w-2/3" />
            </div>
          ) : (
            <>
              <IndexerForm
                form={editForm}
                saving={saving}
                allowKindChange={false}
                submitLabel={t('save')}
                onChange={setEditForm}
                onSubmit={handleUpdate}
              />
              <div className="px-4 pb-4">
                <Separator className="mb-4" />
                <ConfirmDeleteButton
                  label={t('deleteIndexer')}
                  title={t('deleteConfirmTitle')}
                  description={t('deleteIndexerConfirmDescription')}
                  onConfirm={handleDeleteSelected}
                />
              </div>
            </>
          )}
        </SheetContent>
      </Sheet>

      {loading ? <IndexersSkeleton /> : null}
      {!loading && items.length === 0 ? <EmptyIndexers /> : null}
      {!loading && items.length > 0 ? (
        <div className="flex flex-col gap-3.5">
          {items.map((item) => (
            <IndexerRow
              key={item.id}
              item={item}
              activity={activity.data?.find((entry) => entry.indexerId === item.id)}
              checking={checkingId === item.id}
              toggling={togglingId === item.id}
              onEdit={openEdit}
              onHealthCheck={handleHealthCheck}
              onToggleEnabled={handleToggleEnabled}
            />
          ))}
        </div>
      ) : null}
    </main>
  )
}

function IndexerRow({
  checking,
  toggling,
  item,
  activity,
  onEdit,
  onHealthCheck,
  onToggleEnabled,
}: {
  checking: boolean
  toggling: boolean
  item: IndexerSummary
  activity: IndexerActivity | undefined
  onEdit: (item: IndexerSummary) => Promise<void>
  onHealthCheck: (id: string) => Promise<void>
  onToggleEnabled: (item: IndexerSummary, enabled: boolean) => Promise<void>
}) {
  const { t, i18n } = useTranslation()
  const Icon = item.kind === 'knaben' ? Search : Server
  const failing = item.healthStatus === 'offline'
  const lastFailure = activity?.checks.filter((check) => !check.ok).at(-1)
  return (
    <section aria-label={formatIndexerKind(item.kind)} className="rounded-[14px] bg-glass px-5 py-[18px]">
      <div className="flex flex-wrap items-center gap-3.5 sm:flex-nowrap">
        <span className="grid size-10 shrink-0 place-items-center rounded-[10px] bg-glass-hover text-ink-2">
          <Icon className="size-[18px]" aria-hidden="true" />
        </span>
        <div className="min-w-0 flex-1">
          <b className="flex items-center gap-1.5 font-semibold text-[15px] text-ink">
            {item.kind === 'anynab' && item.description ? item.description : formatIndexerKind(item.kind)}
          </b>
          <small className="block truncate text-[13px] text-ink-3">
            {[item.kind === 'anynab' ? formatIndexerKind(item.kind) : item.description, hostOf(item.endpoint)]
              .filter(Boolean)
              .join(' · ')}
          </small>
        </div>
        <div className="flex w-full shrink-0 items-center gap-3 sm:w-auto">
          <span
            className={cn(
              'mr-auto inline-flex min-w-0 items-center gap-[7px] text-[13px] text-ink-2',
              failing && 'text-danger',
            )}
          >
            <i
              aria-hidden="true"
              className={cn(
                'size-2 shrink-0 rounded-full',
                item.healthStatus === 'online' ? 'bg-ready' : failing ? 'bg-danger' : 'bg-ink-3',
              )}
            />
            {healthLine(item, activity, t, i18n.language)}
          </span>
          <Switch
            aria-label={`${t('indexerEnabled')} ${formatIndexerKind(item.kind)}`}
            checked={item.enabled}
            disabled={toggling}
            onCheckedChange={(enabled) => void onToggleEnabled(item, enabled)}
          />
          <Button
            type="button"
            variant="ghost"
            size="icon"
            aria-label={t('checkConnectionOf', { name: formatIndexerKind(item.kind) })}
            disabled={checking}
            onClick={() => void onHealthCheck(item.id)}
          >
            {checking ? <LoaderCircle className="animate-spin" /> : <RefreshCw />}
          </Button>
          <Button
            type="button"
            variant="ghost"
            size="icon"
            aria-label={t('editIndexerOf', { name: formatIndexerKind(item.kind) })}
            onClick={() => void onEdit(item)}
          >
            <Ellipsis />
          </Button>
        </div>
      </div>
      <ServedKinds serves={item.serves} />
      <HealthTicks checks={activity?.checks ?? []} />
      <div className="mt-1.5 flex justify-between text-[12px] text-ink-3">
        <span>{t('indexerHistoryStart')}</span>
        <span className={cn(lastFailure && failing && 'text-danger')}>
          {lastFailure && failing ? t('indexerLastError', { message: lastFailure.message }) : t('indexerHistoryEvery')}
        </span>
        <span>{t('indexerHistoryNow')}</span>
      </div>
      <div className="mt-4 grid grid-cols-2 gap-3">
        <Stat value={String(activity?.requestsFoundThisWeek ?? 0)} label={t('indexerStatFound')} />
        <Stat
          value={activity?.averageResults === null || !activity ? '—' : String(activity.averageResults)}
          label={t('indexerStatResults')}
        />
      </div>
    </section>
  )
}

// [spec: indexing/indexers/capabilities-shown]
function ServedKinds({ serves }: { serves: IndexerSummary['serves'] }) {
  const { t } = useTranslation()
  if (serves === null) return <p className="mt-3 text-[12px] text-danger">{t('indexerServesUnknown')}</p>
  if (!serves.length) return <p className="mt-3 text-[12px] text-ink-3">{t('indexerServesNothing')}</p>
  return (
    <div className="mt-3 flex flex-wrap items-center gap-2 text-[12px] text-ink-3">
      <span aria-hidden="true">{t('indexerServes')}</span>
      <ul aria-label={t('indexerServes')} className="flex flex-wrap gap-1.5">
        {serves.map((kind) => (
          <li key={kind}>
            <Badge variant="secondary">{t(`indexerServes_${kind}`)}</Badge>
          </li>
        ))}
      </ul>
    </div>
  )
}

function Stat({ value, label }: { value: string; label: string }) {
  return (
    <div className="text-[12.5px] text-ink-3">
      <b className="block font-semibold text-[16px] text-ink tabular-nums">{value}</b>
      {label}
    </div>
  )
}

function HealthTicks({ checks }: { checks: IndexerActivity['checks'] }) {
  const { t } = useTranslation()
  const now = Date.now()
  const slots = Array.from({ length: HISTORY_TICKS }, (_, index) => {
    const end = now - (HISTORY_TICKS - 1 - index) * TICK_MS
    const inSlot = checks.filter((check) => {
      const at = Date.parse(check.checkedAt)
      return at > end - TICK_MS && at <= end
    })
    if (inSlot.length === 0) return 'none'
    return inSlot.every((check) => check.ok) ? 'ok' : 'bad'
  })
  return (
    <div
      role="img"
      aria-label={t('indexerHistoryLabel', {
        ok: slots.filter((slot) => slot === 'ok').length,
        bad: slots.filter((slot) => slot === 'bad').length,
      })}
      className="mt-4 flex h-6 gap-[3px]"
    >
      {slots.map((slot, index) => (
        <i
          // biome-ignore lint/suspicious/noArrayIndexKey: slots are positional
          key={index}
          data-state={slot}
          className={cn(
            'flex-1 rounded-[2px]',
            slot === 'ok' ? 'bg-ready/70' : slot === 'bad' ? 'bg-danger' : 'bg-ink/8',
          )}
        />
      ))}
    </div>
  )
}

function healthLine(
  item: IndexerSummary,
  activity: IndexerActivity | undefined,
  t: (key: string, options?: Record<string, unknown>) => string,
  language: string,
): string {
  if (!item.enabled) return t('disabled')
  if (item.healthStatus === 'offline') {
    const since = activity?.failingSince ?? item.healthCheckedAt
    return since
      ? t('indexerFailingSince', { since: dayjs(since).locale(dateLocale(language)).fromNow() })
      : t('healthOffline')
  }
  if (item.healthStatus === 'online') {
    return activity?.averageLatencyMs
      ? t('indexerHealthyLatency', { ms: activity.averageLatencyMs })
      : t('healthOnline')
  }
  return t('healthUnknown')
}

function hostOf(endpoint: string): string {
  try {
    return new URL(endpoint).host
  } catch {
    return endpoint
  }
}

function IndexersSkeleton() {
  return <Skeleton className="h-40 w-full rounded-[14px]" />
}

function EmptyIndexers() {
  const { t } = useTranslation()

  return (
    <Empty className="min-h-[360px] w-full border">
      <EmptyHeader>
        <EmptyMedia variant="icon">
          <Database />
        </EmptyMedia>
        <EmptyTitle>{t('noIndexers')}</EmptyTitle>
        <EmptyDescription>{t('noIndexersDescription')}</EmptyDescription>
      </EmptyHeader>
    </Empty>
  )
}

function fromSummary(item: IndexerSummary): IndexerFormState {
  return {
    ...emptyIndexerForm,
    id: item.id,
    kind: item.kind === 'jackett' ? 'torznab' : item.kind,
    description: item.description || '',
    endpoint: item.endpoint,
    enabled: item.enabled,
  }
}

function fromDetails(item: IndexerDetails): IndexerFormState {
  const config: Record<string, string> = {}
  for (const [name, value] of Object.entries({ ...item.options, ...item.credentials })) {
    if (name.startsWith(ADDON_CONFIG_PREFIX)) config[name.slice(ADDON_CONFIG_PREFIX.length)] = value
  }
  return {
    ...fromSummary(item),
    apiKey: item.credentials.apiKey || '',
    config,
    trusted: item.options[ADDON_TRUSTED_OPTION] === 'true',
  }
}
