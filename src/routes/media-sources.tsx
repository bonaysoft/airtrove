import type { MetadataSample, MetadataSampleProvider } from '@shared/types/library'
import type {
  AppRuntimeConfig,
  MediaSourceConnection,
  MediaSourceKind,
  MetadataAddon,
  MetadataAddonId,
  MetadataLanguage,
  MetadataPreferences,
  MetadataPreferencesPatch,
  MetadataRefreshInterval,
} from '@shared/types/metadata'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import {
  Award,
  CalendarClock,
  Film,
  Globe,
  Image as ImageIcon,
  ListOrdered,
  LoaderCircle,
  RefreshCw,
  Sparkles,
  Star,
  TriangleAlert,
} from 'lucide-react'
import type { ReactNode } from 'react'
import { useState } from 'react'
import { useTranslation } from 'react-i18next'
import { useSearchParams } from 'react-router'
import { toast } from 'sonner'
import { getTmdbLanguage } from '@/app/i18n'
import {
  AdminBar,
  AdminMain,
  AdminSection,
  adminButtonClass,
  adminCardClass,
  DotLabel,
} from '@/features/admin/admin-ui'
import {
  KeySiteLink,
  keyInputClass,
  Line,
  type ReadWay,
  SourceCardShell,
  SourceControls,
  SourceDialog,
  sampleArtClass,
} from '@/features/admin/source-row'
import { dateLocale } from '@/features/requests/request-status'
import { Segments } from '@/features/title/films-chrome'
import {
  createMediaSource,
  getMediaSource,
  getMetadataPreferences,
  listMetadataAddons,
  readMetadataSample,
  refreshMetadataNow,
  updateMediaSource,
  updateMetadataAddon,
  updateMetadataPreferences,
} from '@/shared/api'
import { useAppRuntimeConfig, useMediaSources } from '@/shared/lib/hooks/use-admin-queries'
import { queryKeys } from '@/shared/lib/query-keys'
import { cn } from '@/shared/lib/utils'
import { Switch } from '@/shared/ui/switch'
import { SubtitleSourceRows, SubtitlesTab } from './media-sources-subtitles'

type Tab = 'sources' | 'subtitles' | 'preferences'

const PRIMARY_SOURCES: Array<{ kind: MediaSourceKind; name: string; icon: ReactNode }> = [
  { kind: 'tmdb', name: 'TMDB', icon: <Film /> },
]

type AddonPlacement = 'first' | 'last'

const ADDON_ROWS: Record<MetadataAddonId, { name: string; icon: ReactNode; placement?: AddonPlacement }> = {
  airmeta: { name: 'AirMeta', icon: <Globe />, placement: 'first' },
  bangumi: { name: 'Bangumi', icon: <Sparkles /> },
  fanart: { name: 'fanart.tv', icon: <ImageIcon /> },
  tvmaze: { name: 'TVmaze', icon: <CalendarClock /> },
  anizip: { name: 'ani.zip', icon: <ListOrdered /> },
  omdb: { name: 'OMDb', icon: <Star />, placement: 'last' },
  mdblist: { name: 'MDBList', icon: <Award />, placement: 'last' },
}

const addonRows = (placement?: AddonPlacement) =>
  (Object.keys(ADDON_ROWS) as MetadataAddonId[])
    .filter((id) => ADDON_ROWS[id].placement === placement)
    .map((id) => ({ id, name: ADDON_ROWS[id].name, icon: ADDON_ROWS[id].icon }))

export function MediaSourcesPage() {
  const { t } = useTranslation()
  const [params] = useSearchParams()
  const param = params.get('tab')
  const tab: Tab = param === 'pref' ? 'preferences' : param === 'subs' ? 'subtitles' : 'sources'
  return (
    <>
      <AdminBar
        title={t('navAdminMetadata')}
        tabs={[
          { label: t('metadataTabSources'), to: '/admin/media-sources', current: tab === 'sources' },
          { label: t('metadataTabSubtitles'), to: '/admin/media-sources?tab=subs', current: tab === 'subtitles' },
          { label: t('metadataTabPreferences'), to: '/admin/media-sources?tab=pref', current: tab === 'preferences' },
        ]}
      />
      <AdminMain>
        {tab === 'sources' ? <SourcesTab /> : tab === 'subtitles' ? <SubtitlesTab /> : <PreferencesTab />}
      </AdminMain>
    </>
  )
}

function SourcesTab() {
  const { t } = useTranslation()
  const runtime = useAppRuntimeConfig()
  const addons = useQuery({
    queryKey: queryKeys.metadata.addons,
    queryFn: async () => (await listMetadataAddons()).items,
  })
  return (
    <AdminSection title={t('metadataSources')}>
      <div className="grid gap-3.5">
        {addonRows('first').map((addon) => (
          <AddonCard key={addon.id} {...addon} addon={addons.data?.find((item) => item.id === addon.id)} />
        ))}
        {PRIMARY_SOURCES.map((source) => (
          <PrimarySourceCard key={source.kind} {...source} config={runtime.data} />
        ))}
        {addonRows().map((addon) => (
          <AddonCard key={addon.id} {...addon} addon={addons.data?.find((item) => item.id === addon.id)} />
        ))}
        <SubtitleSourceRows />
        {addonRows('last').map((addon) => (
          <AddonCard key={addon.id} {...addon} addon={addons.data?.find((item) => item.id === addon.id)} />
        ))}
      </div>
    </AdminSection>
  )
}

function useSample(provider: MetadataSampleProvider, enabled = true) {
  const { i18n } = useTranslation()
  const language = getTmdbLanguage(i18n.language)
  return useQuery({
    queryKey: [...queryKeys.metadata.sample(provider), language],
    queryFn: () => readMetadataSample(provider, language),
    enabled,
    staleTime: 5 * 60 * 1000,
    refetchOnWindowFocus: false,
  })
}

const KEY_SITES: Partial<Record<MediaSourceKind | MetadataAddonId, string>> = {
  tmdb: 'https://www.themoviedb.org/settings/api',
  omdb: 'https://www.omdbapi.com/apikey.aspx',
  fanart: 'https://fanart.tv/get-an-api-key/',
  mdblist: 'https://mdblist.com/preferences/',
}

function KeyInput({
  label,
  keyHint,
  value,
  onChange,
}: {
  label: string
  keyHint: string | null
  value: string
  onChange: (value: string) => void
}) {
  const { t } = useTranslation()
  return (
    <input
      type="password"
      autoComplete="off"
      aria-label={label}
      className={keyInputClass}
      placeholder={keyHint ? t('metadataKeyReplace', { hint: keyHint }) : t('metadataPasteKey')}
      value={value}
      onChange={(event) => onChange(event.target.value)}
    />
  )
}

interface ReadWayOption {
  way: ReadWay
  unavailable?: string
}

function SourceSettingsDialog({
  open,
  name,
  options,
  current,
  keyHint,
  site,
  about,
  pending,
  onOpenChange,
  onSave,
  onRemoveKey,
}: {
  open: boolean
  name: string
  options: ReadWayOption[]
  current: ReadWay | null
  keyHint: string | null
  site?: string
  about?: string
  pending: boolean
  onOpenChange: (open: boolean) => void
  onSave: (way: ReadWay, key?: string) => void
  onRemoveKey?: () => void
}) {
  const { t } = useTranslation()
  const [choice, setChoice] = useState<ReadWay>(
    current ?? options.find((option) => !option.unavailable)?.way ?? 'airmeta',
  )
  const [draft, setDraft] = useState('')
  const key = draft.trim()
  const onlyKey = options.length === 1 && options[0]?.way === 'key'
  const canSubmit = choice === 'key' ? Boolean(key) || (Boolean(keyHint) && current !== 'key') : choice !== current
  const keyField = (
    <div className="grid gap-1.5">
      <KeyInput label={t('metadataKeyTitle', { provider: name })} keyHint={keyHint} value={draft} onChange={setDraft} />
      {site && !onlyKey ? (
        <span className="text-[12px] text-ink-3">
          <KeySiteLink site={site} />
        </span>
      ) : null}
    </div>
  )
  return (
    <SourceDialog
      open={open}
      title={onlyKey ? t('metadataKeyTitle', { provider: name }) : t('metadataConnectionTitle', { provider: name })}
      description={
        onlyKey && about ? (
          <>
            {about}
            {site ? (
              <>
                {' '}
                <KeySiteLink site={site} />
              </>
            ) : null}
          </>
        ) : undefined
      }
      footerStart={
        keyHint && onRemoveKey ? (
          <button type="button" className={adminButtonClass} disabled={pending} onClick={onRemoveKey}>
            {t('metadataKeyRemove')}
          </button>
        ) : null
      }
      submitLabel={t('save')}
      canSubmit={canSubmit}
      pending={pending}
      onOpenChange={onOpenChange}
      onSubmit={() => onSave(choice, choice === 'key' && key ? key : undefined)}
    >
      {onlyKey ? (
        keyField
      ) : (
        <fieldset aria-label={t('metadataConnectionTitle', { provider: name })} className="grid gap-2.5 border-0 p-0">
          {options.map((option) => {
            const checked = choice === option.way
            const disabled = Boolean(option.unavailable) && current !== option.way
            return (
              <div
                key={option.way}
                className={cn(
                  'rounded-xl border border-line p-3.5 transition-colors has-focus-visible:border-ink-3',
                  checked && 'border-ink-3 bg-glass',
                  disabled && 'opacity-50',
                )}
              >
                <label className={cn('flex items-start gap-3', disabled ? 'cursor-not-allowed' : 'cursor-pointer')}>
                  <input
                    type="radio"
                    name={`${name}-read-way`}
                    value={option.way}
                    checked={checked}
                    disabled={disabled}
                    className="sr-only"
                    onChange={() => setChoice(option.way)}
                  />
                  <span
                    aria-hidden="true"
                    className={cn(
                      'mt-0.5 grid size-4 flex-none place-items-center rounded-full border border-ink-3',
                      checked && 'border-ink',
                    )}
                  >
                    {checked ? <i className="size-2 rounded-full bg-ink" /> : null}
                  </span>
                  <span className="min-w-0">
                    <b className="block font-semibold text-[14px] text-ink">{t(`metadataWay_${option.way}`)}</b>
                    <span className="mt-0.5 block text-[12px] text-ink-3 leading-normal">
                      {option.unavailable ?? t(`metadataWayBody_${option.way}`, { provider: name })}
                    </span>
                  </span>
                </label>
                {option.way === 'key' && checked ? <div className="mt-3 pl-7">{keyField}</div> : null}
              </div>
            )
          })}
        </fieldset>
      )}
    </SourceDialog>
  )
}

function PrimarySourceCard({
  kind,
  name,
  icon,
  config,
}: {
  kind: MediaSourceKind
  name: string
  icon: ReactNode
  config: AppRuntimeConfig | undefined
}) {
  const { t } = useTranslation()
  const queryClient = useQueryClient()
  const sources = useMediaSources()
  const [open, setOpen] = useState(false)
  const record = sources.data?.find((item) => item.kind === kind && item.enabled)
  const details = useQuery({
    queryKey: [...queryKeys.mediaSources, record?.id],
    queryFn: () => getMediaSource(record?.id ?? ''),
    enabled: Boolean(record),
  })
  const sample = useSample(kind)
  const connection = config?.[kind].connection
  const storedKey = details.data?.credentials.apiKey ?? ''
  const directWay: ReadWay = 'key'
  const way: ReadWay | null = connection === 'proxy' ? 'airmeta' : connection === 'direct' ? directWay : null

  const save = useMutation({
    mutationFn: async (input: { connection: MediaSourceConnection; apiKey?: string }) => {
      const credentials: Record<string, string> = input.apiKey === undefined ? {} : { apiKey: input.apiKey }
      if (record) {
        return updateMediaSource(record.id, {
          kind,
          connection: input.connection,
          credentials,
          options: { connection: input.connection },
          enabled: true,
        })
      }
      return createMediaSource({
        kind,
        description: name,
        connection: input.connection,
        credentials,
        options: { connection: input.connection },
        enabled: true,
      })
    },
    onSuccess: async () => {
      setOpen(false)
      toast.success(t('metadataConnectionSaved'))
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: queryKeys.mediaSources }),
        queryClient.invalidateQueries({ queryKey: queryKeys.appConfig }),
      ])
      await queryClient.resetQueries({ queryKey: queryKeys.metadata.sample(kind) })
    },
    onError: (error) => toast.error(error instanceof Error ? error.message : t('metadataSaveFailed')),
  })
  const loading = sample.isFetching || save.isPending

  return (
    <SourceCardShell
      icon={icon}
      name={name}
      description={t(`metadataSourceProvides_${kind}`)}
      sample={<SampleLine sample={sample.data} loading={loading} icon={icon} />}
      status={<SampleStatus sample={sample.data} loading={loading} latency />}
      actions={
        <>
          <SourceControls
            name={name}
            way={way}
            configurable={Boolean(connection)}
            onOpen={() => setOpen(true)}
            toggle={
              <span className="flex" title={t('metadataSourceRequired')}>
                <Switch aria-label={t('metadataSourceRequiredLabel', { provider: name })} checked disabled />
              </span>
            }
          />
          <SourceSettingsDialog
            key={String(open)}
            open={open}
            name={name}
            options={[
              {
                way: 'airmeta',
                unavailable: config?.[kind].proxyAvailable ? undefined : t('metadataWayUnavailable_airmeta'),
              },
              { way: directWay },
            ]}
            current={way}
            keyHint={storedKey ? storedKey.slice(-4) : null}
            site={KEY_SITES[kind]}
            pending={save.isPending}
            onOpenChange={setOpen}
            onSave={(next, apiKey) =>
              save.mutate({ connection: next === 'airmeta' ? 'proxy' : 'direct', ...(apiKey ? { apiKey } : {}) })
            }
          />
        </>
      }
    />
  )
}

function AddonCard({
  id,
  name,
  icon,
  addon,
}: {
  id: MetadataAddonId
  name: string
  icon: ReactNode
  addon: MetadataAddon | undefined
}) {
  const { t } = useTranslation()
  const queryClient = useQueryClient()
  const [open, setOpen] = useState(false)
  const hasKey = Boolean(addon?.keyHint)
  const available = addon?.available ?? false
  const enabled = addon?.enabled ?? false
  const sample = useSample(id, available && (!addon?.requiresKey || hasKey))
  const save = useMutation({
    mutationFn: (patch: { enabled?: boolean; apiKey?: string }) => updateMetadataAddon(id, patch),
    onSuccess: async (_, patch) => {
      if (patch.apiKey !== undefined) {
        setOpen(false)
        toast.success(t(patch.apiKey ? 'metadataKeySaved' : 'metadataConnectionSaved'))
      }
      await queryClient.invalidateQueries({ queryKey: queryKeys.metadata.addons })
      await queryClient.resetQueries({ queryKey: queryKeys.metadata.sample(id) })
    },
    onError: (error) => toast.error(error instanceof Error ? error.message : t('metadataSaveFailed')),
  })
  const loading = sample.isFetching || save.isPending
  const needsKey = Boolean(addon?.requiresKey && !hasKey)
  const way: ReadWay | null =
    addon?.connection === 'proxy' ? 'airmeta' : addon?.connection === 'direct' ? (hasKey ? 'key' : 'direct') : null
  const configurable = Boolean(addon?.takesKey)
  const switchable = addon?.switchable ?? true
  const options: ReadWayOption[] = addon?.servedByAirMeta ? [{ way: 'airmeta' }, { way: 'key' }] : [{ way: 'key' }]

  return (
    <SourceCardShell
      icon={icon}
      name={name}
      description={t(`metadataAddonProvides_${id}`)}
      sample={
        enabled && sample.isEnabled ? (
          <SampleLine sample={sample.data} loading={loading} addon={id} icon={icon} />
        ) : (
          <SampleLine idle icon={icon} />
        )
      }
      status={
        enabled ? (
          <SampleStatus sample={sample.data} loading={loading} latency />
        ) : addon && !available ? (
          <DotLabel tone="off">
            {t(id === 'airmeta' ? 'metadataAirMetaUnavailable' : 'metadataAddonNotServed')}
          </DotLabel>
        ) : (
          <DotLabel tone="off">{t('metadataAddonOff')}</DotLabel>
        )
      }
      actions={
        <>
          <SourceControls
            name={name}
            way={way}
            configurable={configurable}
            onOpen={() => setOpen(true)}
            toggle={
              id === 'airmeta' || (addon && !switchable && configurable) ? null : addon && !switchable ? (
                <span className="flex" title={t('metadataAddonAlwaysOn')}>
                  <Switch aria-label={t('metadataAddonAlwaysOnLabel', { provider: name })} checked={enabled} disabled />
                </span>
              ) : (
                <Switch
                  aria-label={t('metadataAddonToggle', { provider: name })}
                  checked={enabled}
                  disabled={!addon || save.isPending || (!available && !enabled)}
                  onCheckedChange={(checked) =>
                    checked && needsKey ? setOpen(true) : save.mutate({ enabled: checked })
                  }
                />
              )
            }
          />
          {addon && configurable ? (
            <SourceSettingsDialog
              key={String(open)}
              open={open}
              name={name}
              options={options}
              current={way}
              keyHint={addon.keyHint}
              site={KEY_SITES[id]}
              about={t(`metadataKeyAbout_${id}`)}
              pending={save.isPending}
              onOpenChange={setOpen}
              onSave={(next, apiKey) =>
                save.mutate(
                  next === 'airmeta'
                    ? { apiKey: '' }
                    : {
                        apiKey: apiKey ?? '',
                        ...(switchable && !enabled ? { enabled: true } : {}),
                      },
                )
              }
              onRemoveKey={
                !addon.servedByAirMeta
                  ? () => save.mutate({ apiKey: '', ...(switchable ? { enabled: false } : {}) })
                  : undefined
              }
            />
          ) : null}
        </>
      }
    />
  )
}

function sampleArtSize(shape: 'poster' | 'square' | 'logo') {
  return shape === 'poster' ? 'h-12 w-8' : shape === 'square' ? 'size-11' : 'h-9 w-[72px]'
}

function SampleLine(
  props:
    | {
        sample: MetadataSample | undefined
        loading: boolean
        addon?: MetadataAddonId
        icon: ReactNode
        idle?: false
      }
    | { idle: true; icon: ReactNode },
) {
  const { t } = useTranslation()
  if (props.idle) {
    return (
      <Line art={<span className={cn(sampleArtClass, 'h-12 w-8 opacity-60')}>{props.icon}</span>}>
        <span className="block truncate text-[13px] text-ink-3">{t('metadataSampleWhenOn')}</span>
      </Line>
    )
  }
  const { sample, loading, addon, icon } = props
  if (loading || !sample) {
    return (
      <Line
        art={
          <span className={cn(sampleArtClass, 'h-12 w-8')}>
            <LoaderCircle className="animate-spin" />
          </span>
        }
        live
      >
        <span className="block truncate text-[13px] text-ink-3">{t('metadataSampleReading')}</span>
      </Line>
    )
  }
  if (!sample.ok && sample.pending) {
    return (
      <Line art={<span className={cn(sampleArtClass, 'h-12 w-8 opacity-60')}>{props.icon}</span>} live>
        <span className="block truncate text-[13px] text-ink-3">{t('metadataSamplePending')}</span>
      </Line>
    )
  }
  if (!sample.ok) {
    return (
      <Line
        art={
          <span className={cn(sampleArtClass, 'h-12 w-8 text-in-flight')}>
            <TriangleAlert />
          </span>
        }
        live
      >
        <b className="block truncate font-semibold text-[14px] text-ink">{t('metadataSampleFailed')}</b>
        <small className="mt-0.5 block truncate text-[12px] text-ink-3" title={sample.message}>
          {sample.message}
        </small>
      </Line>
    )
  }
  const title = addon === 'fanart' ? t('metadataFanartLogo') : sample.title
  const isLogo = sample.imageShape === 'logo'
  const meta = addon
    ? [
        addon === 'fanart'
          ? t('metadataAddonUse_fanart')
          : addon === 'bangumi' && sample.subtitle
            ? t('metadataBangumiScore', { score: Number(sample.subtitle).toFixed(1) })
            : sample.subtitle,
      ].filter(Boolean)
    : [
        sample.subtitle,
        sample.connection
          ? t(sample.connection === 'proxy' ? 'metadataSampleViaProxy' : 'metadataSampleViaDirect')
          : null,
        sample.language ? languageLabel(sample.language, t) : null,
      ].filter(Boolean)
  return (
    <Line
      art={
        sample.imageUrl ? (
          <img
            src={sample.imageUrl}
            alt=""
            referrerPolicy="no-referrer"
            data-theme={isLogo ? 'dark' : undefined}
            className={cn(
              'flex-none rounded-[5px]',
              sampleArtSize(sample.imageShape),
              isLogo ? 'bg-ground-raise object-contain p-1' : 'object-cover',
            )}
          />
        ) : (
          <span className={cn(sampleArtClass, sampleArtSize(sample.imageShape))}>{icon}</span>
        )
      }
      live
    >
      <b className="block truncate font-semibold text-[14px] text-ink">{title}</b>
      <small className="mt-0.5 block truncate text-[12px] text-ink-3" title={meta.join(' · ')}>
        {meta.join(' · ')}
      </small>
      {sample.attributionUrl ? (
        <a
          href={sample.attributionUrl}
          target="_blank"
          rel="noopener noreferrer"
          className="text-xs text-ink-2 underline"
        >
          {URL.parse(sample.attributionUrl)?.hostname}
        </a>
      ) : null}
    </Line>
  )
}

function SampleStatus({
  sample,
  loading,
  latency = false,
}: {
  sample: MetadataSample | undefined
  loading: boolean
  latency?: boolean
}) {
  const { t } = useTranslation()
  if (loading || !sample) return <DotLabel tone="off">{t('metadataSampleChecking')}</DotLabel>
  if (!sample.ok && sample.pending) return <DotLabel tone="off">{t('metadataSamplePending')}</DotLabel>
  return sample.ok ? (
    <DotLabel tone="ok">
      <span>
        {t('metadataSourceOk')}
        {latency ? <span className="text-ink-3 tabular-nums"> · {sample.latencyMs} ms</span> : null}
      </span>
    </DotLabel>
  ) : (
    <DotLabel tone="warn">{t('metadataSourceFailing')}</DotLabel>
  )
}

function languageLabel(language: string, t: (key: string) => string) {
  if (language === 'original') return t('metadataLanguageOriginal')
  return language.startsWith('zh') ? '中文' : language.startsWith('en') ? 'English' : language
}

function PreferencesTab() {
  const { t, i18n } = useTranslation()
  const queryClient = useQueryClient()
  const preferences = useQuery({ queryKey: queryKeys.metadata.preferences, queryFn: getMetadataPreferences })
  const save = useMutation({
    mutationFn: (patch: MetadataPreferencesPatch) => updateMetadataPreferences(patch),
    onSuccess: async (next, patch) => {
      queryClient.setQueryData(queryKeys.metadata.preferences, next)
      if (patch.language !== undefined || patch.localizedArtwork !== undefined) {
        await queryClient.invalidateQueries({
          predicate: (query) => query.queryKey[0] !== 'metadata' || query.queryKey[1] === 'sample',
        })
      }
    },
    onError: (error) => toast.error(error instanceof Error ? error.message : t('metadataSaveFailed')),
  })
  const refresh = useMutation({
    mutationFn: refreshMetadataNow,
    onSuccess: async () => {
      toast.success(t('metadataRefreshStarted'))
      await queryClient.invalidateQueries({ queryKey: queryKeys.metadata.preferences })
    },
    onError: (error) => toast.error(error instanceof Error ? error.message : t('metadataSaveFailed')),
  })
  const value: MetadataPreferences | undefined = preferences.data

  return (
    <>
      <AdminSection title={t('metadataPrefLanguage')}>
        <PreferenceRow
          title={
            !value?.language
              ? t('metadataPrefLanguageTitle')
              : value.language === 'original'
                ? t('metadataPrefLanguageOriginalTitle')
                : t('metadataPrefLanguageChosenTitle', { language: METADATA_LANGUAGE_NAMES[value.language] })
          }
          description={
            !value?.language
              ? t('metadataPrefLanguageUnset')
              : value.language === 'original'
                ? t('metadataPrefLanguageOriginalBody')
                : t('metadataPrefLanguageBody', { language: METADATA_LANGUAGE_NAMES[value.language] })
          }
        >
          <Segments<MetadataLanguage>
            label={t('metadataPrefLanguage')}
            value={value?.language ?? ('' as MetadataLanguage)}
            options={[
              { value: 'zh-CN', label: METADATA_LANGUAGE_NAMES['zh-CN'] },
              { value: 'en-US', label: METADATA_LANGUAGE_NAMES['en-US'] },
              { value: 'original', label: t('metadataLanguageOriginal') },
            ]}
            onChange={(language) => save.mutate({ language })}
          />
        </PreferenceRow>
      </AdminSection>
      <AdminSection title={t('metadataPrefArtwork')}>
        <PreferenceRow title={t('metadataPrefArtworkTitle')} description={t('metadataPrefArtworkBody')}>
          <Switch
            aria-label={t('metadataPrefArtworkTitle')}
            checked={value?.localizedArtwork ?? true}
            disabled={!value || save.isPending}
            onCheckedChange={(localizedArtwork) => save.mutate({ localizedArtwork })}
          />
        </PreferenceRow>
      </AdminSection>
      <AdminSection title={t('metadataPrefRefresh')}>
        <PreferenceRow
          title={t('metadataPrefRefreshTitle')}
          description={
            value?.lastRefreshedAt
              ? t('metadataPrefRefreshBody', {
                  date: new Date(value.lastRefreshedAt).toLocaleDateString(dateLocale(i18n.language), {
                    month: 'long',
                    day: 'numeric',
                  }),
                })
              : t('metadataPrefRefreshNever')
          }
        >
          <Segments<MetadataRefreshInterval>
            label={t('metadataPrefRefresh')}
            value={value?.refreshInterval ?? 'weekly'}
            options={[
              { value: 'daily', label: t('metadataRefreshDaily') },
              { value: 'weekly', label: t('metadataRefreshWeekly') },
              { value: 'monthly', label: t('metadataRefreshMonthly') },
            ]}
            onChange={(refreshInterval) => save.mutate({ refreshInterval })}
          />
          <button
            type="button"
            className={adminButtonClass}
            disabled={refresh.isPending}
            onClick={() => refresh.mutate()}
          >
            {refresh.isPending ? <LoaderCircle className="animate-spin" /> : <RefreshCw />}
            {t('metadataRefreshNow')}
          </button>
        </PreferenceRow>
      </AdminSection>
    </>
  )
}

const METADATA_LANGUAGE_NAMES: Record<Exclude<MetadataLanguage, 'original'>, string> = {
  'zh-CN': '中文',
  'en-US': 'English',
}

function PreferenceRow({ title, description, children }: { title: string; description: string; children: ReactNode }) {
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
