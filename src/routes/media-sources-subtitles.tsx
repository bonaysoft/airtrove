import type {
  SubtitleCoverage,
  SubtitleMissingItem,
  SubtitlePreferences,
  SubtitlePreferencesPatch,
  SubtitleRetryDays,
  SubtitleSource,
  SubtitleSourcePatch,
} from '@shared/types/library'
import type { SubtitleSourceId } from '@shared/types/metadata'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { Captions, LoaderCircle, RefreshCw } from 'lucide-react'
import { type ReactNode, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { toast } from 'sonner'
import { AdminSection, adminButtonClass, adminCardClass, DotLabel } from '@/features/admin/admin-ui'
import { Sentence, Token } from '@/features/admin/rule-sentence'
import {
  KeySiteLink,
  keyInputClass,
  Line,
  SourceCardShell,
  SourceControls,
  SourceDialog,
  sampleArtClass,
} from '@/features/admin/source-row'
import { useProGate } from '@/features/license/pro-gate'
import { dateLocale } from '@/features/requests/request-status'
import {
  getSubtitleCoverage,
  getSubtitlePreferences,
  listMissingSubtitles,
  listSubtitleSources,
  searchMissingSubtitlesAgain,
  updateSubtitlePreferences,
  updateSubtitleSource,
} from '@/shared/api'
import { queryKeys } from '@/shared/lib/query-keys'
import { cn } from '@/shared/lib/utils'
import { Dialog, DialogContent, DialogHeader, DialogTitle } from '@/shared/ui/dialog'
import { Switch } from '@/shared/ui/switch'

const inputClass =
  'h-9 w-full min-w-0 rounded-[9px] border border-line bg-ground px-3 font-medium text-base mouse:text-[14px] text-ink outline-none placeholder:text-ink-3 focus-visible:border-ink-3'

const SOURCE_NAMES: Record<SubtitleSourceId, string> = {
  assrt: '伪射手（assrt.net）',
  opensubtitles: 'OpenSubtitles',
}

const SOURCE_SITES: Record<SubtitleSourceId, string> = {
  assrt: 'https://assrt.net',
  opensubtitles: 'https://www.opensubtitles.com',
}

export function SubtitlesTab() {
  const { t } = useTranslation()
  const queryClient = useQueryClient()
  const preferences = useQuery({ queryKey: queryKeys.metadata.subtitlePreferences, queryFn: getSubtitlePreferences })
  const gate = useProGate()
  const save = useMutation({
    mutationFn: (patch: SubtitlePreferencesPatch) => updateSubtitlePreferences(patch),
    onSuccess: (next) => queryClient.setQueryData(queryKeys.metadata.subtitlePreferences, next),
    onError: (error) => {
      if (!gate.explains(error)) toast.error(error instanceof Error ? error.message : t('subtitlesSaveFailed'))
    },
  })
  const value = preferences.data

  return (
    <>
      <CoverageSection />
      <AdminSection title={t('subtitlesWanted')}>
        <div className={adminCardClass}>
          {value ? <RuleSentence value={value} onChange={(patch) => save.mutate(patch)} /> : <Loading />}
        </div>
      </AdminSection>
      <AdminSection title={t('subtitlesAfterFound')}>
        <SettingRow title={t('subtitlesSyncTitle')} description={t('subtitlesSyncBody')}>
          <Switch
            aria-label={t('subtitlesSyncTitle')}
            checked={value?.autoSync ?? true}
            disabled={!value || save.isPending}
            onCheckedChange={(autoSync) => save.mutate({ autoSync })}
          />
        </SettingRow>
      </AdminSection>
      <AdminSection title={t('subtitlesWhenMissing')}>
        {value ? (
          <>
            <TranslationRow
              value={value}
              pending={save.isPending}
              onChange={(patch) =>
                patch.translation?.enabled && !gate.allowsFeature('machineTranslatedSubtitles')
                  ? undefined
                  : save.mutate(patch)
              }
            />
            {gate.dialog}
          </>
        ) : (
          <div className={adminCardClass}>
            <Loading />
          </div>
        )}
      </AdminSection>
    </>
  )
}

function Loading() {
  return <LoaderCircle className="size-4 animate-spin text-ink-3" aria-hidden="true" />
}

function SettingRow({ title, description, children }: { title: string; description: string; children: ReactNode }) {
  return (
    <div className={cn(adminCardClass, 'flex flex-col gap-4 sm:flex-row sm:items-center')}>
      <div className="min-w-0 flex-1">
        <b className="block font-bold text-[15px] text-ink">{title}</b>
        <div className="mt-1 text-[13px] text-ink-3">{description}</div>
      </div>
      <div className="flex flex-wrap items-center gap-3">{children}</div>
    </div>
  )
}

function CoverageSection() {
  const { t, i18n } = useTranslation()
  const queryClient = useQueryClient()
  const [showAll, setShowAll] = useState(false)
  const coverage = useQuery({ queryKey: queryKeys.metadata.subtitleCoverage, queryFn: getSubtitleCoverage })
  const again = useMutation({
    mutationFn: searchMissingSubtitlesAgain,
    onSuccess: async () => {
      toast.success(t('subtitlesSearchQueued'))
      await queryClient.invalidateQueries({ queryKey: queryKeys.metadata.subtitles })
    },
    onError: (error) => toast.error(error instanceof Error ? error.message : t('subtitlesSaveFailed')),
  })
  const data: SubtitleCoverage | undefined = coverage.data
  const number = new Intl.NumberFormat(dateLocale(i18n.language))
  const share = data?.total ? Math.floor((data.withChinese / data.total) * 100) : 0

  return (
    <AdminSection
      title={t('subtitlesCoverage')}
      actions={
        <button
          type="button"
          className={adminButtonClass}
          disabled={again.isPending || !data?.missing}
          onClick={() => again.mutate()}
        >
          {again.isPending ? <LoaderCircle className="animate-spin" /> : <RefreshCw />}
          {t('subtitlesSearchAllAgain')}
        </button>
      }
    >
      <div className={adminCardClass}>
        {data ? (
          <>
            <dl className="grid grid-cols-2 gap-x-9 gap-y-4 sm:flex sm:flex-wrap">
              <Stat value={`${share}%`} label={t('subtitlesShareWithChinese')} />
              <Stat value={number.format(data.external)} label={t('subtitlesExternal')} />
              <Stat value={number.format(data.embedded)} label={t('subtitlesEmbedded')} />
              <Stat value={number.format(data.missing)} label={t('subtitlesMissingCount')} />
            </dl>
            <div className="mt-[18px] flex flex-wrap items-center gap-3.5">
              <span className="flex-none text-[13px] text-ink-3">{t('subtitlesMissingLead')}</span>
              {data.missing ? (
                <>
                  <ul className="flex min-w-0 flex-1 gap-2.5 overflow-hidden" aria-label={t('subtitlesMissingTitle')}>
                    {data.missingSample.map((item) => (
                      <li key={item.mediaFileId} className="flex-none">
                        <Poster item={item} />
                      </li>
                    ))}
                  </ul>
                  <button type="button" className={adminButtonClass} onClick={() => setShowAll(true)}>
                    {t('subtitlesMissingAll', { count: data.missing })}
                  </button>
                </>
              ) : (
                <span className="text-[13px] text-ink-2">{t('subtitlesMissingNone')}</span>
              )}
            </div>
          </>
        ) : (
          <Loading />
        )}
      </div>
      <MissingDialog open={showAll} onClose={() => setShowAll(false)} />
    </AdminSection>
  )
}

function Stat({ value, label }: { value: string; label: string }) {
  return (
    <div className="flex flex-col-reverse">
      <dt className="text-[13px] text-ink-3">{label}</dt>
      <dd className="font-bold text-[28px] text-ink tabular-nums tracking-[-0.02em]">{value}</dd>
    </div>
  )
}

function itemTitle(item: SubtitleMissingItem, untitled: string): string {
  const name = item.title ?? untitled
  if (item.seasonNumber === null || item.episodeNumber === null) return name
  return `${name} S${String(item.seasonNumber).padStart(2, '0')}E${String(item.episodeNumber).padStart(2, '0')}`
}

function Poster({ item, className }: { item: SubtitleMissingItem; className?: string }) {
  const { t } = useTranslation()
  const title = itemTitle(item, t('subtitlesUntitled'))
  return item.posterUrl ? (
    <img
      src={item.posterUrl}
      alt={title}
      title={title}
      className={cn('aspect-[2/3] w-12 flex-none rounded-[7px] object-cover', className)}
    />
  ) : (
    <span
      title={title}
      className={cn(
        'grid aspect-[2/3] w-12 flex-none place-items-center rounded-[7px] bg-glass-hover text-ink-3 [&_svg]:size-4',
        className,
      )}
    >
      <Captions aria-label={title} />
    </span>
  )
}

function MissingDialog({ open, onClose }: { open: boolean; onClose: () => void }) {
  const { t, i18n } = useTranslation()
  const [page, setPage] = useState(1)
  const missing = useQuery({
    queryKey: queryKeys.metadata.subtitleMissing(page),
    queryFn: () => listMissingSubtitles(page),
    enabled: open,
  })
  const pagination = missing.data?.pagination
  const when = (iso: string | null) => {
    if (iso === null) return t('subtitlesMissingStopped')
    if (Date.parse(iso) <= Date.now()) return t('subtitlesMissingSoon')
    return t('subtitlesMissingNext', {
      date: new Date(iso).toLocaleDateString(dateLocale(i18n.language), { month: 'long', day: 'numeric' }),
    })
  }
  return (
    <Dialog open={open} onOpenChange={(next) => (next ? null : onClose())}>
      <DialogContent className="max-h-[86vh] gap-0 overflow-hidden p-0 sm:max-w-[560px]">
        <DialogHeader className="border-line border-b px-[22px] py-4">
          <DialogTitle>{t('subtitlesMissingTitle')}</DialogTitle>
        </DialogHeader>
        <ul className="max-h-[60vh] overflow-y-auto px-[22px] py-2">
          {missing.data?.items.map((item) => (
            <li key={item.mediaFileId} className="flex items-center gap-3 border-line border-b py-2.5 last:border-b-0">
              <Poster item={item} className="w-9" />
              <div className="min-w-0 flex-1">
                <b className="block truncate font-semibold text-[14px] text-ink">
                  {itemTitle(item, t('subtitlesUntitled'))}
                </b>
                <small className="text-[12px] text-ink-3">{when(item.nextSearchAt)}</small>
              </div>
              {item.machineTranslated ? (
                <span className="rounded-md bg-glass-hover px-2 py-0.5 font-semibold text-[12px] text-ink-2">
                  {t('subtitlesMachineBadge')}
                </span>
              ) : null}
            </li>
          )) ?? (
            <li className="py-4">
              <Loading />
            </li>
          )}
        </ul>
        {pagination && pagination.totalPages > 1 ? (
          <div className="flex items-center justify-end gap-2 border-line border-t px-[22px] py-3">
            <span className="mr-auto text-[13px] text-ink-3 tabular-nums">
              {pagination.page} / {pagination.totalPages}
            </span>
            <button type="button" className={adminButtonClass} disabled={page <= 1} onClick={() => setPage(page - 1)}>
              {t('subtitlesPrevious')}
            </button>
            <button
              type="button"
              className={adminButtonClass}
              disabled={page >= pagination.totalPages}
              onClick={() => setPage(page + 1)}
            >
              {t('subtitlesNext')}
            </button>
          </div>
        ) : null}
      </DialogContent>
    </Dialog>
  )
}

const RETRY_DAYS: SubtitleRetryDays[] = [7, 30, 90, 0]

function RuleSentence({
  value,
  onChange,
}: {
  value: SubtitlePreferences
  onChange: (patch: SubtitlePreferencesPatch) => void
}) {
  const { t } = useTranslation()
  const chinese = [
    { value: 'zh-Hans', label: t('subtitlesLang_zhHans') },
    { value: 'zh-Hant', label: t('subtitlesLang_zhHant') },
  ]
  return (
    <Sentence
      className="text-[17px] text-ink-2 leading-[2.2]"
      text={t('subtitlesRuleSentence')}
      tokens={{
        primary: (
          <Token
            label={t('subtitlesRulePrimary')}
            value={value.primaryLanguage}
            options={chinese}
            onChange={(next) => onChange({ primaryLanguage: next as SubtitlePreferences['primaryLanguage'] })}
          />
        ),
        fallback: (
          <Token
            label={t('subtitlesRuleFallback')}
            value={value.fallbackLanguage ?? ''}
            options={[
              ...chinese.filter((option) => option.value !== value.primaryLanguage),
              { value: '', label: t('subtitlesLang_none') },
            ]}
            onChange={(next) =>
              onChange({ fallbackLanguage: (next || null) as SubtitlePreferences['fallbackLanguage'] })
            }
          />
        ),
        extra: (
          <Token
            label={t('subtitlesRuleExtra')}
            value={value.extraLanguage ?? ''}
            options={[
              { value: 'en', label: t('subtitlesLang_en') },
              { value: '', label: t('subtitlesLang_none') },
            ]}
            onChange={(next) => onChange({ extraLanguage: next === 'en' ? 'en' : null })}
          />
        ),
        bilingual: (
          <Token
            label={t('subtitlesRuleBilingual')}
            value={value.preferBilingual ? 'yes' : 'no'}
            options={[
              { value: 'yes', label: t('subtitlesBilingualYes') },
              { value: 'no', label: t('subtitlesBilingualNo') },
            ]}
            onChange={(next) => onChange({ preferBilingual: next === 'yes' })}
          />
        ),
        embedded: (
          <Token
            label={t('subtitlesRuleEmbedded')}
            value={value.embeddedCounts ? 'yes' : 'no'}
            options={[
              { value: 'yes', label: t('subtitlesEmbeddedYes') },
              { value: 'no', label: t('subtitlesEmbeddedNo') },
            ]}
            onChange={(next) => onChange({ embeddedCounts: next === 'yes' })}
          />
        ),
        interval: (
          <Token
            label={t('subtitlesRuleInterval')}
            value={value.retryInterval}
            options={[
              { value: 'daily', label: t('subtitlesIntervalDaily') },
              { value: 'weekly', label: t('subtitlesIntervalWeekly') },
            ]}
            onChange={(next) => onChange({ retryInterval: next as SubtitlePreferences['retryInterval'] })}
          />
        ),
        days: (
          <Token
            label={t('subtitlesRuleDays')}
            value={String(value.retryDays)}
            options={RETRY_DAYS.map((days) => ({
              value: String(days),
              label: days === 0 ? t('subtitlesDaysForever') : t('subtitlesDays', { count: days }),
            }))}
            onChange={(next) => onChange({ retryDays: Number(next) as SubtitleRetryDays })}
          />
        ),
      }}
    />
  )
}

export function SubtitleSourceRows() {
  const sources = useQuery({
    queryKey: queryKeys.metadata.subtitleSources,
    queryFn: async () => (await listSubtitleSources()).items,
  })
  return (
    <>
      {(['assrt', 'opensubtitles'] as const).map((id) => (
        <SourceRow key={id} id={id} source={sources.data?.find((item) => item.id === id)} />
      ))}
    </>
  )
}

function SourceRow({ id, source }: { id: SubtitleSourceId; source: SubtitleSource | undefined }) {
  const { t, i18n } = useTranslation()
  const queryClient = useQueryClient()
  const [open, setOpen] = useState(false)
  const name = SOURCE_NAMES[id]
  const save = useMutation({
    mutationFn: (patch: SubtitleSourcePatch) => updateSubtitleSource(id, patch),
    onSuccess: async (_, patch) => {
      if (patch.apiKey !== undefined || patch.username !== undefined || patch.password !== undefined) {
        setOpen(false)
        toast.success(t('subtitlesCredentialsSaved'))
      }
      await queryClient.invalidateQueries({ queryKey: queryKeys.metadata.subtitleSources })
    },
    onError: (error) => toast.error(error instanceof Error ? error.message : t('subtitlesSaveFailed')),
  })
  const enabled = source?.enabled ?? false
  const configured = source?.configured ?? false
  const resetAt = source?.resetAt
    ? new Date(source.resetAt).toLocaleString(dateLocale(i18n.language), {
        month: 'numeric',
        day: 'numeric',
        hour: '2-digit',
        minute: '2-digit',
      })
    : '—'
  const status = !enabled ? (
    <DotLabel tone="off">{t('subtitlesSourceOff')}</DotLabel>
  ) : source?.status === 'quota' ? (
    <DotLabel tone="warn">{t('subtitlesStatusQuota')}</DotLabel>
  ) : source?.status === 'error' ? (
    <DotLabel tone="warn">{t('metadataSourceFailing')}</DotLabel>
  ) : (
    <DotLabel tone="ok">{source?.status === 'ok' ? t('metadataSourceOk') : t('subtitlesStatusOn')}</DotLabel>
  )
  const meta =
    source?.status === 'quota'
      ? t('subtitlesQuotaBack', { time: resetAt })
      : source?.status === 'error'
        ? (source.message ?? '')
        : source?.username
          ? t('subtitlesAccount', { username: source.username })
          : null
  const art = (
    <span className={cn(sampleArtClass, 'h-12 w-8', !enabled && 'opacity-60')}>
      <Captions />
    </span>
  )

  return (
    <SourceCardShell
      icon={<Captions />}
      name={name}
      description={t(`subtitlesSourceShort_${id}`)}
      sample={
        enabled ? (
          <Line art={art} live>
            <b className="block truncate font-semibold text-[14px] text-ink">
              {t('subtitlesFoundThisWeek', { count: source?.foundThisWeek ?? 0 })}
            </b>
            {meta ? (
              <small className="mt-0.5 block truncate text-[12px] text-ink-3" title={meta}>
                {meta}
              </small>
            ) : id === 'assrt' ? (
              <small className="mt-0.5 block truncate text-[12px] text-ink-3">
                <a
                  href={SOURCE_SITES.assrt}
                  target="_blank"
                  rel="noreferrer"
                  className="underline-offset-2 hover:underline"
                >
                  {t('subtitlesSourceCredit_assrt')}
                </a>
              </small>
            ) : null}
          </Line>
        ) : (
          <Line art={art}>
            <span className="block truncate text-[13px] text-ink-3">{t('subtitlesSampleWhenOn')}</span>
          </Line>
        )
      }
      status={status}
      actions={
        <>
          <SourceControls
            name={name}
            way={configured ? 'key' : null}
            configurable={Boolean(source)}
            onOpen={() => setOpen(true)}
            toggle={
              <Switch
                aria-label={t('subtitlesSourceToggle', { source: name })}
                checked={enabled}
                disabled={!source || save.isPending}
                onCheckedChange={(next) => (configured ? save.mutate({ enabled: next }) : setOpen(true))}
              />
            }
          />
          {source ? (
            <CredentialsDialog
              key={String(open)}
              open={open}
              id={id}
              name={name}
              source={source}
              pending={save.isPending}
              onOpenChange={setOpen}
              onSave={(patch) => save.mutate(patch)}
            />
          ) : null}
        </>
      }
    />
  )
}

function CredentialsDialog({
  open,
  id,
  name,
  source,
  pending,
  onOpenChange,
  onSave,
}: {
  open: boolean
  id: SubtitleSourceId
  name: string
  source: SubtitleSource
  pending: boolean
  onOpenChange: (open: boolean) => void
  onSave: (patch: SubtitleSourcePatch) => void
}) {
  const { t } = useTranslation()
  const [apiKey, setApiKey] = useState('')
  const [username, setUsername] = useState(source.username ?? '')
  const [password, setPassword] = useState('')
  const stored = source.configured ? t('subtitlesStoredSecret') : t('metadataPasteKey')
  const patch: SubtitleSourcePatch = {}
  if (apiKey.trim()) patch.apiKey = apiKey.trim()
  if (id === 'opensubtitles' && username.trim() !== (source.username ?? '')) patch.username = username.trim()
  if (id === 'opensubtitles' && password) patch.password = password
  const changed = Object.keys(patch).length > 0
  if (!source.configured) patch.enabled = true
  return (
    <SourceDialog
      open={open}
      title={t('subtitlesSourceEdit', { source: name })}
      description={
        <>
          {t(`subtitlesSourceDesc_${id}`)} <KeySiteLink site={SOURCE_SITES[id]} />
        </>
      }
      submitLabel={t('save')}
      canSubmit={changed}
      pending={pending}
      onOpenChange={onOpenChange}
      onSubmit={() => onSave(patch)}
    >
      <Field label={id === 'assrt' ? t('subtitlesAssrtToken') : t('subtitlesOsApiKey')}>
        <input
          type="password"
          autoComplete="off"
          className={keyInputClass}
          placeholder={stored}
          value={apiKey}
          onChange={(event) => setApiKey(event.target.value)}
        />
      </Field>
      {id === 'opensubtitles' ? (
        <div className="grid gap-3 sm:grid-cols-2">
          <Field label={t('subtitlesOsUsername')}>
            <input
              autoComplete="off"
              className={inputClass}
              value={username}
              onChange={(event) => setUsername(event.target.value)}
            />
          </Field>
          <Field label={t('subtitlesOsPassword')}>
            <input
              type="password"
              autoComplete="new-password"
              className={keyInputClass}
              placeholder={source.configured ? t('subtitlesStoredSecret') : undefined}
              value={password}
              onChange={(event) => setPassword(event.target.value)}
            />
          </Field>
        </div>
      ) : null}
    </SourceDialog>
  )
}

function Field({ label, children }: { label: string; children: ReactNode }) {
  return (
    // biome-ignore lint/a11y/noLabelWithoutControl: the control is the child
    <label className="block min-w-0">
      <span className="mb-1.5 block text-[12px] text-ink-3">{label}</span>
      {children}
    </label>
  )
}

function TranslationRow({
  value,
  pending,
  onChange,
}: {
  value: SubtitlePreferences
  pending: boolean
  onChange: (patch: SubtitlePreferencesPatch) => void
}) {
  const { t } = useTranslation()
  const [baseUrl, setBaseUrl] = useState<string | null>(null)
  const [apiKey, setApiKey] = useState('')
  const [model, setModel] = useState<string | null>(null)
  const translation = value.translation
  const sent = useRef<{ baseUrl?: string | null; model?: string }>({})
  const commit = () => {
    const patch: NonNullable<SubtitlePreferencesPatch['translation']> = {}
    const savedUrl = sent.current.baseUrl !== undefined ? sent.current.baseUrl : translation.baseUrl
    const savedModel = sent.current.model ?? translation.model
    if (baseUrl !== null && baseUrl.trim() !== (savedUrl ?? '')) patch.baseUrl = baseUrl.trim() || null
    if (model?.trim() && model.trim() !== savedModel) patch.model = model.trim()
    if (apiKey.trim()) patch.apiKey = apiKey.trim()
    if (Object.keys(patch).length === 0) return
    sent.current = {
      ...sent.current,
      ...('baseUrl' in patch ? { baseUrl: patch.baseUrl } : {}),
      ...(patch.model ? { model: patch.model } : {}),
    }
    onChange({ translation: patch })
    setApiKey('')
  }
  const onEnter = (event: React.KeyboardEvent) => {
    if (event.key === 'Enter') commit()
  }
  return (
    <div className={cn(adminCardClass, 'flex flex-col gap-4')}>
      <div className="flex flex-col gap-4 sm:flex-row sm:items-center">
        <div className="min-w-0 flex-1">
          <b className="block font-bold text-[15px] text-ink">{t('subtitlesTranslateTitle')}</b>
          <div className="mt-1 text-[13px] text-ink-3">{t('subtitlesTranslateBody')}</div>
        </div>
        <Switch
          aria-label={t('subtitlesTranslateToggle')}
          checked={translation.enabled}
          disabled={pending || (!translation.enabled && !(translation.baseUrl && translation.keyHint))}
          onCheckedChange={(enabled) => onChange({ translation: { enabled } })}
        />
      </div>
      <div className="grid gap-3 sm:grid-cols-[2fr_1.4fr_1fr]">
        <Field label={t('subtitlesTranslateUrl')}>
          <input
            className={inputClass}
            inputMode="url"
            placeholder="https://api.openai.com/v1"
            value={baseUrl ?? translation.baseUrl ?? ''}
            onChange={(event) => setBaseUrl(event.target.value)}
            onBlur={commit}
            onKeyDown={onEnter}
          />
        </Field>
        <Field label={t('subtitlesTranslateKey')}>
          <input
            type="password"
            autoComplete="off"
            className={cn(inputClass, 'tracking-[.06em]')}
            placeholder={translation.keyHint ? `••••••••${translation.keyHint}` : 'sk-…'}
            value={apiKey}
            onChange={(event) => setApiKey(event.target.value)}
            onBlur={commit}
            onKeyDown={onEnter}
          />
        </Field>
        <Field label={t('subtitlesTranslateModel')}>
          <input
            className={inputClass}
            value={model ?? translation.model}
            onChange={(event) => setModel(event.target.value)}
            onBlur={commit}
            onKeyDown={onEnter}
          />
        </Field>
      </div>
    </div>
  )
}
