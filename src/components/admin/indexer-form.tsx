import {
  ADDON_CONFIG_PREFIX,
  ADDON_TRUSTED_OPTION,
  type AddonConfigField,
  DEFAULT_KNABEN_ENDPOINT,
  INDEXER_KIND_LABELS,
  type IndexerAddonManifest,
  type IndexerInput,
  type IndexerKind,
} from '@shared/types/acquisition'
import { useQuery } from '@tanstack/react-query'
import { LoaderCircle, Plus } from 'lucide-react'
import { type FormEvent, type ReactNode, useEffect, useRef } from 'react'
import { useTranslation } from 'react-i18next'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Select, SelectContent, SelectGroup, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { Skeleton } from '@/components/ui/skeleton'
import { Switch } from '@/components/ui/switch'
import { readIndexerAddon } from '@/lib/api'
import { queryKeys } from '@/lib/query-keys'
import { cn } from '@/lib/utils'

export type IndexerFormKind = Exclude<IndexerKind, 'jackett'>

export type IndexerFormState = {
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

export const emptyIndexerForm: IndexerFormState = {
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

export function indexerNeedsApiKey(form: IndexerFormState): boolean {
  return API_KEY_KINDS.includes(form.kind) || (form.kind === 'anynab' && form.addon?.auth === 'bearer')
}

export function IndexerForm({
  form,
  onChange,
  onSubmit,
  saving,
  allowKindChange,
  submitLabel,
  className,
  noValidate,
  error,
}: {
  form: IndexerFormState
  onChange: (form: IndexerFormState) => void
  onSubmit: (event: FormEvent<HTMLFormElement>) => void
  saving: boolean
  allowKindChange: boolean
  submitLabel: string
  className?: string
  noValidate?: boolean
  error?: string | null
}) {
  const { t } = useTranslation()
  const kinds = Object.keys(DEFAULT_ENDPOINTS) as IndexerFormKind[]
  const kindItems = kinds.map((value) => ({ label: formatIndexerKind(value), value }))

  function handleKindChange(kind: string | null) {
    const nextKind = kinds.find((value) => value === kind) ?? emptyIndexerForm.kind
    const isDefault = !form.endpoint.trim() || Object.values(DEFAULT_ENDPOINTS).includes(form.endpoint)
    onChange({ ...form, kind: nextKind, endpoint: isDefault ? DEFAULT_ENDPOINTS[nextKind] : form.endpoint })
  }

  return (
    <form onSubmit={onSubmit} noValidate={noValidate} className={cn('flex flex-col gap-4 p-4', className)}>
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

      {indexerNeedsApiKey(form) ? (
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

      {error ? (
        <p role="alert" className="text-[13px] text-danger">
          {error}
        </p>
      ) : null}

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
  const { t } = useTranslation()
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
            <SelectValue placeholder={t('addonChoose')} />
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

export function toIndexerInput(form: IndexerFormState): IndexerInput {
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

export function formatIndexerKind(kind: IndexerKind): string {
  return INDEXER_KIND_LABELS[kind]
}
