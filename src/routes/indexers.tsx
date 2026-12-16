import {
  DEFAULT_KNABEN_ENDPOINT,
  INDEXER_MEDIA_KINDS,
  type IndexerActivity,
  type IndexerDetails,
  type IndexerInput,
  type IndexerKind,
  type IndexerMediaKind,
  type IndexerSummary,
} from '@shared/types/acquisition'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import dayjs from 'dayjs'
import relativeTime from 'dayjs/plugin/relativeTime'
import { Database, Ellipsis, LoaderCircle, Plus, RefreshCw, Search, Server } from 'lucide-react'
import type { FormEvent, ReactNode } from 'react'
import { useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { useLocation, useSearchParams } from 'react-router'
import { toast } from 'sonner'
import { PageHeader, SegmentedLinks, ToolbarSpacer } from '@/components/app-shell/page-header'
import { ConfirmDeleteButton } from '@/components/confirm-delete-button'
import { dateLocale } from '@/components/requests/request-status'
import { Button } from '@/components/ui/button'
import { Empty, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from '@/components/ui/empty'
import { Input } from '@/components/ui/input'
import { Select, SelectContent, SelectGroup, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { Separator } from '@/components/ui/separator'
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from '@/components/ui/sheet'
import { Skeleton } from '@/components/ui/skeleton'
import { Switch } from '@/components/ui/switch'
import { useProGate } from '@/features/license/pro-gate'
import { MusicSourcesTab } from '@/features/music-sources'
import { useIndexers } from '@/hooks/use-admin-queries'
import {
  checkIndexerHealth,
  createIndexer,
  deleteIndexer,
  getIndexer,
  listIndexerActivity,
  updateIndexer,
} from '@/lib/api'
import { queryKeys } from '@/lib/query-keys'
import { cn } from '@/lib/utils'
import { RulesTab } from '@/routes/indexing-rules'

dayjs.extend(relativeTime)

type IndexerFormKind = Exclude<IndexerKind, 'jackett'>

type IndexerFormState = {
  kind: IndexerFormKind
  description: string
  endpoint: string
  apiKey: string
  enabled: boolean
  priority: number
  mediaKinds: IndexerMediaKind[]
}

const initialForm: IndexerFormState = {
  kind: 'knaben',
  description: '',
  endpoint: DEFAULT_KNABEN_ENDPOINT,
  apiKey: '',
  enabled: true,
  priority: 1,
  mediaKinds: [...INDEXER_MEDIA_KINDS],
}

const DEFAULT_ENDPOINTS: Record<IndexerFormKind, string> = {
  knaben: DEFAULT_KNABEN_ENDPOINT,
  yts: 'https://movies-api.accel.li',
  torrentscsv: 'https://torrents-csv.com',
  subsplease: 'https://subsplease.org',
  prowlarr: 'http://127.0.0.1:9696',
  torznab: 'http://127.0.0.1:9117/api/v2.0/indexers/all/results/torznab/',
}

const API_KEY_KINDS: readonly IndexerFormKind[] = ['prowlarr', 'torznab']
const VIDEO_ONLY_KINDS: readonly IndexerFormKind[] = ['yts', 'subsplease']

const HISTORY_TICKS = 48
const TICK_MS = 30 * 60_000

export function IndexersPage() {
  const { t } = useTranslation()
  const [searchParams] = useSearchParams()
  const location = useLocation()
  const tabParam = searchParams.get('tab')
  const tab = tabParam === 'rules' || tabParam === 'sources' ? tabParam : 'list'
  const [createOpen, setCreateOpen] = useState(false)
  const [addSourceOpen, setAddSourceOpen] = useState(false)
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
        toolbar={
          <>
            <SegmentedLinks
              label={t('indexingTabs')}
              items={[
                { to: location.pathname, label: t('indexingTabIndexers'), active: tab === 'list' },
                {
                  to: `${location.pathname}?tab=sources`,
                  label: t('indexingTabMusicSources'),
                  active: tab === 'sources',
                },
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
            ) : tab === 'sources' ? (
              <button
                type="button"
                className="inline-flex h-[34px] shrink-0 items-center gap-1.5 rounded-[10px] bg-glass px-3 font-medium text-[14px] text-ink hover:bg-glass-hover"
                onClick={() => setAddSourceOpen(true)}
              >
                <Plus className="size-4" aria-hidden="true" />
                <span className="max-sm:sr-only">{t('addMusicSource')}</span>
              </button>
            ) : null}
          </>
        }
      />
      {tab === 'rules' ? (
        <RulesTab />
      ) : tab === 'sources' ? (
        <MusicSourcesTab addOpen={addSourceOpen} setAddOpen={setAddSourceOpen} />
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
  const [createForm, setCreateForm] = useState<IndexerFormState>(initialForm)
  const [editForm, setEditForm] = useState<IndexerFormState>(initialForm)

  useEffect(() => {
    if (indexers.error) {
      toast.error(indexers.error instanceof Error ? indexers.error.message : t('indexersLoadFailed'))
    }
  }, [indexers.error, t])

  async function handleCreate(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    setSaving(true)
    try {
      await createIndexer(toIndexerInput(createForm))
      setCreateForm(initialForm)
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
    if (!selectedId) return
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

function IndexerForm({
  form,
  onChange,
  onSubmit,
  saving,
  allowKindChange,
  submitLabel,
}: {
  form: IndexerFormState
  onChange: (form: IndexerFormState) => void
  onSubmit: (event: FormEvent<HTMLFormElement>) => void
  saving: boolean
  allowKindChange: boolean
  submitLabel: string
}) {
  const { t } = useTranslation()
  const kinds = Object.keys(DEFAULT_ENDPOINTS) as IndexerFormKind[]
  const videoOnly = VIDEO_ONLY_KINDS.includes(form.kind)
  const kindItems = kinds.map((value) => ({ label: formatIndexerKind(value), value }))

  function handleKindChange(kind: string | null) {
    const nextKind = kinds.find((value) => value === kind) ?? initialForm.kind
    const isDefault = !form.endpoint.trim() || Object.values(DEFAULT_ENDPOINTS).includes(form.endpoint)
    const mediaKinds: IndexerMediaKind[] = VIDEO_ONLY_KINDS.includes(nextKind)
      ? ['video']
      : videoOnly
        ? [...INDEXER_MEDIA_KINDS]
        : form.mediaKinds
    onChange({ ...form, kind: nextKind, endpoint: isDefault ? DEFAULT_ENDPOINTS[nextKind] : form.endpoint, mediaKinds })
  }

  function toggleKind(kind: IndexerMediaKind, on: boolean) {
    const next = on ? [...new Set([...form.mediaKinds, kind])] : form.mediaKinds.filter((value) => value !== kind)
    if (next.length > 0) onChange({ ...form, mediaKinds: INDEXER_MEDIA_KINDS.filter((value) => next.includes(value)) })
  }

  return (
    <form onSubmit={onSubmit} className="flex flex-col gap-4 p-4">
      <Field label={t('indexerKind')}>
        {allowKindChange ? (
          <Select items={kindItems} value={form.kind} onValueChange={handleKindChange}>
            <SelectTrigger>
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectGroup>
                {kindItems.map((item) => (
                  <SelectItem key={item.value} value={item.value}>
                    {item.label}
                  </SelectItem>
                ))}
              </SelectGroup>
            </SelectContent>
          </Select>
        ) : (
          <Input value={formatIndexerKind(form.kind)} disabled />
        )}
      </Field>

      <Field label={t('indexerEndpoint')}>
        <Input
          aria-label={t('indexerEndpoint')}
          value={form.endpoint}
          onChange={(event) => onChange({ ...form, endpoint: event.target.value })}
          placeholder={DEFAULT_ENDPOINTS[form.kind]}
          required
        />
      </Field>

      {API_KEY_KINDS.includes(form.kind) ? (
        <Field label={t('apiKey')}>
          <Input
            aria-label={t('apiKey')}
            type="password"
            value={form.apiKey}
            onChange={(event) => onChange({ ...form, apiKey: event.target.value })}
            required
          />
        </Field>
      ) : null}

      <Field label={t('indexerDescription')}>
        <Input
          value={form.description}
          onChange={(event) => onChange({ ...form, description: event.target.value })}
          placeholder={t('indexerDescriptionPlaceholder')}
        />
      </Field>

      <Field label={t('indexerPriority')}>
        <Input
          type="number"
          min={1}
          max={99}
          value={form.priority}
          onChange={(event) =>
            onChange({ ...form, priority: Math.max(1, Math.min(99, Number(event.target.value) || 1)) })
          }
        />
        <span className="mt-1 block text-muted-foreground text-xs">{t('indexerPriorityHint')}</span>
      </Field>

      <fieldset>
        <legend className="mb-1.5 block font-medium text-muted-foreground text-xs uppercase tracking-[0.08em]">
          {t('indexerUsedFor')}
        </legend>
        <div className="flex flex-wrap gap-3">
          {INDEXER_MEDIA_KINDS.map((kind) => (
            <label key={kind} className="inline-flex items-center gap-2 text-sm">
              <input
                type="checkbox"
                checked={form.mediaKinds.includes(kind)}
                disabled={videoOnly}
                onChange={(event) => toggleKind(kind, event.target.checked)}
              />
              {t(`indexerKind_${kind}`)}
            </label>
          ))}
        </div>
      </fieldset>

      <div className="flex items-center justify-between rounded-lg border px-3 py-2.5">
        <span className="font-medium text-sm">{t('indexerEnabled')}</span>
        <Switch checked={form.enabled} onCheckedChange={(enabled) => onChange({ ...form, enabled })} />
      </div>

      <Button type="submit" disabled={saving}>
        {saving ? (
          <LoaderCircle data-icon="inline-start" className="animate-spin" />
        ) : (
          <Plus data-icon="inline-start" />
        )}
        {submitLabel}
      </Button>
    </form>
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
      <div className="flex items-center gap-3.5">
        <span className="grid size-10 shrink-0 place-items-center rounded-[10px] bg-glass-hover text-ink-2">
          <Icon className="size-[18px]" aria-hidden="true" />
        </span>
        <div className="min-w-0">
          <b className="flex items-center gap-1.5 font-semibold text-[15px] text-ink">{formatIndexerKind(item.kind)}</b>
          <small className="block truncate text-[13px] text-ink-3">
            {[item.description, hostOf(item.endpoint)].filter(Boolean).join(' · ')}
          </small>
        </div>
        <div className="ml-auto flex shrink-0 items-center gap-3">
          <span className={cn('inline-flex items-center gap-[7px] text-[13px] text-ink-2', failing && 'text-danger')}>
            <i
              aria-hidden="true"
              className={cn(
                'size-2 rounded-full',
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
      <HealthTicks checks={activity?.checks ?? []} />
      <div className="mt-1.5 flex justify-between text-[12px] text-ink-3">
        <span>{t('indexerHistoryStart')}</span>
        <span className={cn(lastFailure && failing && 'text-danger')}>
          {lastFailure && failing ? t('indexerLastError', { message: lastFailure.message }) : t('indexerHistoryEvery')}
        </span>
        <span>{t('indexerHistoryNow')}</span>
      </div>
      <div className="mt-4 grid grid-cols-2 gap-3 sm:grid-cols-4">
        <Stat value={String(activity?.requestsFoundThisWeek ?? 0)} label={t('indexerStatFound')} />
        <Stat
          value={activity?.averageResults === null || !activity ? '—' : String(activity.averageResults)}
          label={t('indexerStatResults')}
        />
        <Stat
          value={t('indexerPriorityValue', { value: item.priority })}
          label={item.priority === 1 ? t('indexerPriorityFirst') : ''}
        />
        <Stat value={item.mediaKinds.map((kind) => t(`indexerKind_${kind}`)).join(' · ')} label={t('indexerUsedFor')} />
      </div>
    </section>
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

function Field({ children, className, label }: { children: ReactNode; className?: string; label: string }) {
  return (
    <div className={className}>
      <span className="mb-1.5 block font-medium text-muted-foreground text-xs uppercase tracking-[0.08em]">
        {label}
      </span>
      {children}
    </div>
  )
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

function toIndexerInput(form: IndexerFormState): IndexerInput {
  return {
    description: form.description.trim() || undefined,
    kind: form.kind,
    endpoint: form.endpoint.trim(),
    credentials: API_KEY_KINDS.includes(form.kind) ? { apiKey: form.apiKey } : {},
    options: {},
    enabled: form.enabled,
    priority: form.priority,
    mediaKinds: form.mediaKinds,
  }
}

function fromSummary(item: IndexerSummary): IndexerFormState {
  return {
    ...initialForm,
    kind: item.kind === 'jackett' ? 'torznab' : item.kind,
    description: item.description || '',
    endpoint: item.endpoint,
    enabled: item.enabled,
    priority: item.priority,
    mediaKinds: item.mediaKinds,
  }
}

function fromDetails(item: IndexerDetails): IndexerFormState {
  return {
    ...fromSummary(item),
    apiKey: item.credentials.apiKey || '',
  }
}

function formatIndexerKind(kind: IndexerKind): string {
  return {
    prowlarr: 'Prowlarr',
    knaben: 'Knaben',
    jackett: 'Torznab',
    torznab: 'Torznab',
    yts: 'YTS',
    torrentscsv: 'TorrentsCSV',
    subsplease: 'SubsPlease',
  }[kind]
}
