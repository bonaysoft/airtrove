import {
  ADDON_CONFIG_PREFIX,
  ADDON_TRUSTED_OPTION,
  type AddonConfigField,
  DEFAULT_KNABEN_ENDPOINT,
  type IndexerActivity,
  type IndexerAddonManifest,
  type IndexerDetails,
  type IndexerInput,
  type IndexerKind,
  type IndexerSummary,
} from '@shared/types/acquisition'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import dayjs from 'dayjs'
import relativeTime from 'dayjs/plugin/relativeTime'
import { Database, Ellipsis, LoaderCircle, Plus, RefreshCw, Search, Server } from 'lucide-react'
import type { FormEvent, ReactNode } from 'react'
import { useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { useLocation, useSearchParams } from 'react-router'
import { toast } from 'sonner'
import { PageHeader, SegmentedLinks, ToolbarSpacer } from '@/components/app-shell/page-header'
import { ConfirmDeleteButton } from '@/components/confirm-delete-button'
import { dateLocale } from '@/components/requests/request-status'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Empty, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from '@/components/ui/empty'
import { Input } from '@/components/ui/input'
import { Select, SelectContent, SelectGroup, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { Separator } from '@/components/ui/separator'
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from '@/components/ui/sheet'
import { Skeleton } from '@/components/ui/skeleton'
import { Switch } from '@/components/ui/switch'
import { useProGate } from '@/features/license/pro-gate'
import { useIndexers } from '@/hooks/use-admin-queries'
import {
  checkIndexerHealth,
  createIndexer,
  deleteIndexer,
  getIndexer,
  listIndexerActivity,
  readIndexerAddon,
  updateIndexer,
} from '@/lib/api'
import { queryKeys } from '@/lib/query-keys'
import { cn } from '@/lib/utils'
import { RulesTab } from '@/routes/indexing-rules'

dayjs.extend(relativeTime)

type IndexerFormKind = Exclude<IndexerKind, 'jackett'>

type IndexerFormState = {
  id?: string
  kind: IndexerFormKind
  description: string
  endpoint: string
  apiKey: string
  enabled: boolean
  config: Record<string, string>
  trusted: boolean
  addon: IndexerAddonManifest | null
}

const initialForm: IndexerFormState = {
  kind: 'knaben',
  description: '',
  endpoint: DEFAULT_KNABEN_ENDPOINT,
  apiKey: '',
  enabled: true,
  config: {},
  trusted: false,
  addon: null,
}

const DEFAULT_ENDPOINTS: Record<IndexerFormKind, string> = {
  knaben: DEFAULT_KNABEN_ENDPOINT,
  yts: 'https://movies-api.accel.li',
  torrentscsv: 'https://torrents-csv.com',
  subsplease: 'https://subsplease.org',
  prowlarr: 'http://127.0.0.1:9696',
  torznab: 'http://127.0.0.1:9117/api/v2.0/indexers/all/results/torznab/',
  // [spec: indexing/indexers/newznab-form]
  newznab: '',
  anynab: '',
}

const ENDPOINT_PLACEHOLDERS: Partial<Record<IndexerFormKind, string>> = {
  newznab: 'https://indexer.example.com/api',
  anynab: 'https://addon.example.com/anynab',
}

const API_KEY_KINDS: readonly IndexerFormKind[] = ['prowlarr', 'torznab', 'newznab']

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
  const [createForm, setCreateForm] = useState<IndexerFormState>(initialForm)
  const [editForm, setEditForm] = useState<IndexerFormState>(initialForm)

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
  const kindItems = kinds.map((value) => ({ label: formatIndexerKind(value), value }))

  function handleKindChange(kind: string | null) {
    const nextKind = kinds.find((value) => value === kind) ?? initialForm.kind
    const isDefault = !form.endpoint.trim() || Object.values(DEFAULT_ENDPOINTS).includes(form.endpoint)
    onChange({ ...form, kind: nextKind, endpoint: isDefault ? DEFAULT_ENDPOINTS[nextKind] : form.endpoint })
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

      <Field label={form.kind === 'anynab' ? t('addonUrl') : t('indexerEndpoint')}>
        <Input
          aria-label={form.kind === 'anynab' ? t('addonUrl') : t('indexerEndpoint')}
          value={form.endpoint}
          onChange={(event) => onChange({ ...form, endpoint: event.target.value })}
          placeholder={ENDPOINT_PLACEHOLDERS[form.kind] ?? DEFAULT_ENDPOINTS[form.kind]}
          required
        />
      </Field>

      {form.kind === 'anynab' ? <AddonFields form={form} onChange={onChange} /> : null}

      {API_KEY_KINDS.includes(form.kind) || (form.kind === 'anynab' && form.addon?.auth === 'bearer') ? (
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

      <div className="flex items-center justify-between rounded-lg border px-3 py-2.5">
        <span className="font-medium text-sm">{t('indexerEnabled')}</span>
        <Switch
          aria-label={t('indexerEnabled')}
          checked={form.enabled}
          onCheckedChange={(enabled) => onChange({ ...form, enabled })}
        />
      </div>

      <Button type="submit" disabled={saving || (form.kind === 'anynab' && !form.addon)}>
        {saving ? (
          <LoaderCircle data-icon="inline-start" className="animate-spin" />
        ) : allowKindChange ? (
          <Plus data-icon="inline-start" />
        ) : null}
        {submitLabel}
      </Button>
    </form>
  )
}

// [spec: indexing/anynab/added-by-url] [spec: indexing/anynab/duplicate-warned]
function AddonFields({ form, onChange }: { form: IndexerFormState; onChange: (form: IndexerFormState) => void }) {
  const { t } = useTranslation()
  const url = form.endpoint.trim()
  const addon = useQuery({
    queryKey: [...queryKeys.indexers, 'addon', url, form.id ?? null] as const,
    queryFn: ({ signal }) => readIndexerAddon(url, form.id, signal),
    enabled: URL.canParse(url),
    retry: false,
    staleTime: 60_000,
  })
  const manifest = addon.data ?? null
  const formRef = useRef(form)
  formRef.current = form
  useEffect(() => {
    if (formRef.current.addon !== manifest) onChange({ ...formRef.current, addon: manifest })
  }, [manifest, onChange])

  if (!URL.canParse(url)) return <p className="text-[13px] text-ink-3">{t('addonUrlHint')}</p>
  if (addon.isLoading) return <Skeleton className="h-14 w-full" />
  if (addon.error) {
    return (
      <p role="alert" className="text-[13px] text-danger">
        {addon.error instanceof Error ? addon.error.message : t('addonReadFailed')}
      </p>
    )
  }
  if (!manifest) return null
  const setValue = (key: string, value: string) => onChange({ ...form, config: { ...form.config, [key]: value } })
  return (
    <>
      <section aria-label={t('addon')} className="rounded-lg border px-3 py-2.5">
        <b className="block font-semibold text-sm">
          {manifest.name}
          {manifest.version ? <span className="ml-1.5 font-normal text-ink-3">{manifest.version}</span> : null}
        </b>
        {manifest.description ? <p className="mt-1 text-[13px] text-ink-3">{manifest.description}</p> : null}
        {manifest.duplicateOf ? (
          <p role="status" className="mt-2 text-[13px] text-in-flight">
            {t('addonAlreadyAdded', { name: manifest.duplicateOf.name })}
          </p>
        ) : null}
      </section>
      {manifest.config.map((field) => (
        <AddonConfigInput
          key={field.key}
          field={field}
          value={form.config[field.key] ?? ''}
          onChange={(value) => setValue(field.key, value)}
        />
      ))}
      <div className="flex items-center justify-between gap-3 rounded-lg border px-3 py-2.5">
        <span>
          <span className="block font-medium text-sm">{t('addonTrusted')}</span>
          <span className="block text-[12px] text-ink-3">{t('addonTrustedHint')}</span>
        </span>
        <Switch
          aria-label={t('addonTrusted')}
          checked={form.trusted}
          onCheckedChange={(trusted) => onChange({ ...form, trusted })}
        />
      </div>
    </>
  )
}

function AddonConfigInput({
  field,
  value,
  onChange,
}: {
  field: AddonConfigField
  value: string
  onChange: (value: string) => void
}) {
  if (field.type === 'boolean') {
    return (
      <div className="flex items-center justify-between rounded-lg border px-3 py-2.5">
        <span className="font-medium text-sm">{field.label}</span>
        <Switch
          aria-label={field.label}
          checked={value === 'true'}
          onCheckedChange={(checked) => onChange(checked ? 'true' : 'false')}
        />
      </div>
    )
  }
  if (field.type === 'select') {
    return (
      <Field label={field.label}>
        <Select items={field.options} value={value || null} onValueChange={(next) => onChange(next ?? '')}>
          <SelectTrigger aria-label={field.label}>
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectGroup>
              {field.options.map((option) => (
                <SelectItem key={option.value} value={option.value}>
                  {option.label}
                </SelectItem>
              ))}
            </SelectGroup>
          </SelectContent>
        </Select>
      </Field>
    )
  }
  return (
    <Field label={field.label}>
      <Input
        aria-label={field.label}
        type={field.secret ? 'password' : field.type === 'number' ? 'number' : 'text'}
        value={value}
        onChange={(event) => onChange(event.target.value)}
        required={field.required}
      />
    </Field>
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
          <b className="flex items-center gap-1.5 font-semibold text-[15px] text-ink">
            {item.kind === 'anynab' && item.description ? item.description : formatIndexerKind(item.kind)}
          </b>
          <small className="block truncate text-[13px] text-ink-3">
            {[item.kind === 'anynab' ? formatIndexerKind(item.kind) : item.description, hostOf(item.endpoint)]
              .filter(Boolean)
              .join(' · ')}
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
  const base = {
    description: form.description.trim() || undefined,
    kind: form.kind,
    endpoint: form.endpoint.trim(),
    enabled: form.enabled,
  }
  if (form.kind !== 'anynab' || !form.addon) {
    return { ...base, credentials: API_KEY_KINDS.includes(form.kind) ? { apiKey: form.apiKey } : {}, options: {} }
  }
  const credentials: Record<string, string> = form.addon.auth === 'bearer' ? { apiKey: form.apiKey } : {}
  const options: Record<string, string> = { [ADDON_TRUSTED_OPTION]: String(form.trusted) }
  for (const field of form.addon.config) {
    const value = form.config[field.key]
    if (value) (field.secret ? credentials : options)[`${ADDON_CONFIG_PREFIX}${field.key}`] = value
  }
  return { ...base, description: base.description ?? form.addon.name, credentials, options }
}

function fromSummary(item: IndexerSummary): IndexerFormState {
  return {
    ...initialForm,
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

function formatIndexerKind(kind: IndexerKind): string {
  return {
    prowlarr: 'Prowlarr',
    knaben: 'Knaben',
    jackett: 'Torznab',
    torznab: 'Torznab',
    newznab: 'Newznab',
    anynab: 'Anynab',
    yts: 'YTS',
    torrentscsv: 'TorrentsCSV',
    subsplease: 'SubsPlease',
  }[kind]
}
