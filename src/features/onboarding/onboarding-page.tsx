import { DEFAULT_KNABEN_ENDPOINT, type IndexerKind, type IndexerSummary } from '@shared/types/acquisition'
import { isSessionDrive, type StorageKind, type StorageSummary } from '@shared/types/storage'
import type { OnboardingStatus } from '@shared/types/views'
import { useMutation, useQueryClient } from '@tanstack/react-query'
import { ArrowRight, Check, Cloud, Database, LogOut, RefreshCw, Search, Server } from 'lucide-react'
import { type FormEvent, type ReactNode, useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { Link, useNavigate, useSearchParams } from 'react-router'
import { toast } from 'sonner'
import { AddStorageWizard } from '@/components/admin/add-storage-wizard'
import { JoinPanel } from '@/components/admin/download-nodes'
import { BrandMark } from '@/components/app-shell/app-sidebar'
import { FullPageLoading } from '@/components/app-shell/full-page-loading'
import { Input } from '@/components/ui/input'
import { PendingClaim, useCloudClaim } from '@/features/license/cloud-account'
import { useEdition, useProGate } from '@/features/license/pro-gate'
import { useIndexers } from '@/hooks/use-admin-queries'
import { useDownloaders } from '@/hooks/use-downloader-queries'
import { useOnboarding } from '@/hooks/use-onboarding'
import { useStorages } from '@/hooks/use-storage-queries'
import { createIndexer } from '@/lib/api'
import { checkIndexerHealth } from '@/lib/api/indexers'
import { checkStorageHealth } from '@/lib/api/storages'
import { sessionQueryKey, signOut } from '@/lib/identity'
import { queryKeys } from '@/lib/query-keys'
import { cn } from '@/lib/utils'

const STEP_ORDER = ['indexer', 'storage', 'downloader'] as const
type StepId = (typeof STEP_ORDER)[number]
type DownloaderMode = 'hosted' | 'self-hosted'
type IndexerFormKind = Exclude<IndexerKind, 'jackett' | 'anynab' | 'newznab'>

const DEFAULT_ENDPOINTS: Record<IndexerFormKind, string> = {
  knaben: DEFAULT_KNABEN_ENDPOINT,
  yts: 'https://movies-api.accel.li',
  torrentscsv: 'https://torrents-csv.com',
  subsplease: 'https://subsplease.org',
  prowlarr: 'http://127.0.0.1:9696',
  torznab: 'http://127.0.0.1:9117/api/v2.0/indexers/all/results/torznab/',
}

const INDEXER_KINDS: readonly IndexerFormKind[] = ['knaben', 'yts', 'torrentscsv', 'subsplease', 'prowlarr', 'torznab']
const STEP_LABEL: Record<StepId, string> = {
  downloader: 'onboardingStepDownloader',
  indexer: 'onboardingStepIndexer',
  storage: 'onboardingStepStorage',
}

const API_KEY_KINDS: readonly IndexerFormKind[] = ['prowlarr', 'torznab']

const primaryClass =
  'inline-flex h-10 shrink-0 items-center gap-2 whitespace-nowrap rounded-[10px] bg-brand px-4 font-semibold text-[13.5px] text-brand-ink transition-opacity hover:opacity-90 disabled:pointer-events-none disabled:opacity-40 [&_svg]:size-4'
const quietClass =
  'inline-flex h-10 shrink-0 items-center gap-2 whitespace-nowrap rounded-[10px] bg-glass px-4 font-semibold text-[13.5px] text-ink transition-colors hover:bg-glass-hover disabled:pointer-events-none disabled:opacity-40 [&_svg]:size-4'
const panelClass = 'rounded-[18px] border border-line bg-glass/40'
const labelClass = 'font-semibold text-[12.5px] text-ink-2'

function isStep(value: string | null): value is StepId {
  return value !== null && (STEP_ORDER as readonly string[]).includes(value)
}

function firstUnfinished(status: OnboardingStatus): StepId {
  return STEP_ORDER.find((step) => !status.steps[step].done) ?? STEP_ORDER[0]
}

function stepIndex(step: StepId): number {
  return STEP_ORDER.indexOf(step)
}

function reachable(status: OnboardingStatus, step: StepId): boolean {
  return STEP_ORDER.slice(0, stepIndex(step)).every((previous) => status.steps[previous].done)
}

function clampedStep(status: OnboardingStatus, step: StepId): StepId {
  if (reachable(status, step)) return step
  return (
    STEP_ORDER.slice(0, stepIndex(step))
      .filter((candidate) => reachable(status, candidate))
      .at(-1) ?? STEP_ORDER[0]
  )
}

export function OnboardingPage() {
  const { t } = useTranslation()
  const navigate = useNavigate()
  const queryClient = useQueryClient()
  const onboarding = useOnboarding()
  const [params, setParams] = useSearchParams()

  const status = onboarding.data
  const requested = params.get('step')
  const [resumed, setResumed] = useState<StepId | null>(null)
  useEffect(() => {
    if (!resumed && status) setResumed(firstUnfinished(status))
  }, [resumed, status])
  const wanted: StepId = isStep(requested) ? requested : (resumed ?? STEP_ORDER[0])
  const activeStep: StepId = status ? clampedStep(status, wanted) : wanted

  function selectStep(step: StepId) {
    const next = new URLSearchParams(params)
    next.set('step', step)
    setParams(next, { replace: true })
  }

  async function handleSignOut() {
    await signOut()
    await queryClient.invalidateQueries({ queryKey: sessionQueryKey })
    navigate('/login', { replace: true })
  }

  if (onboarding.isPending) return <FullPageLoading />

  if (onboarding.isError || !status) {
    return (
      <main className="flex min-h-dvh items-center justify-center bg-ground p-6 text-ink">
        <div className="w-full max-w-md rounded-2xl border border-line bg-ground-raise p-6">
          <h1 className="font-bold text-[18px]">{t('onboardingTitle')}</h1>
          <p className="mt-2 text-[14px] text-ink-3">{t('onboardingLoadFailed')}</p>
          <button type="button" className={cn(quietClass, 'mt-4')} onClick={() => void onboarding.refetch()}>
            {t('tryAgain')}
          </button>
        </div>
      </main>
    )
  }

  return (
    <div className="min-h-dvh bg-ground text-ink">
      <header className="mx-auto flex w-full max-w-[620px] items-center gap-3 px-5 py-5 sm:px-0">
        <BrandMark className="size-8 shrink-0" />
        <div className="min-w-0 flex-1">
          <h1 className="truncate font-bold text-[17px] tracking-[-0.015em]">{t('onboardingTitle')}</h1>
          <p className="hidden truncate text-[12.5px] text-ink-3 sm:block">{t('onboardingSubtitle')}</p>
        </div>
        <button type="button" className={quietClass} onClick={() => void handleSignOut()}>
          <LogOut aria-hidden="true" />
          {t('signOut')}
        </button>
      </header>

      <main className="mx-auto w-full max-w-[620px] px-5 pt-2 pb-24 sm:px-0">
        {status.required ? (
          <FocusLayout
            status={status}
            activeStep={activeStep}
            onSelect={selectStep}
            onNext={() => stepNext(activeStep, selectStep)}
          />
        ) : (
          <ReadyPanel />
        )}
      </main>
    </div>
  )
}

function stepNext(step: StepId, select: (step: StepId) => void): void {
  const next = STEP_ORDER[stepIndex(step) + 1]
  if (next) select(next)
}

function FocusLayout({
  status,
  activeStep,
  onSelect,
  onNext,
}: {
  status: OnboardingStatus
  activeStep: StepId
  onSelect: (step: StepId) => void
  onNext: () => void
}) {
  const { t } = useTranslation()
  return (
    <div className="w-full pt-4">
      <StepTrack status={status} activeStep={activeStep} onSelect={onSelect} />
      <div className="mt-9">
        <p className="font-medium text-[12.5px] text-ink-3 tabular-nums">
          {t('onboardingProgress', { current: stepIndex(activeStep) + 1, total: STEP_ORDER.length })}
        </p>
        <StepBody status={status} step={activeStep} onComplete={onNext} />
      </div>
    </div>
  )
}

function StepTrack({
  status,
  activeStep,
  onSelect,
}: {
  status: OnboardingStatus
  activeStep: StepId
  onSelect: (step: StepId) => void
}) {
  const { t } = useTranslation()
  return (
    <nav aria-label={t('onboardingStepsNav')}>
      <ol className="flex items-stretch gap-2.5">
        {STEP_ORDER.map((step, index) => {
          const done = status.steps[step].done
          const active = step === activeStep
          const open = reachable(status, step)
          return (
            <li key={step} className="min-w-0 flex-1">
              <button
                type="button"
                aria-current={active ? 'step' : undefined}
                disabled={!open}
                onClick={() => onSelect(step)}
                className={cn('group block w-full text-left', open ? 'cursor-pointer' : 'cursor-default')}
              >
                <span
                  className={cn(
                    'block h-[3px] rounded-full transition-colors',
                    done ? 'bg-ready' : active ? 'bg-ink' : open ? 'bg-glass-hover group-hover:bg-ink/30' : 'bg-glass',
                  )}
                />
                <span className="mt-3 flex items-center gap-1.5">
                  {done ? (
                    <Check className="size-3.5 shrink-0 text-ready" aria-hidden="true" />
                  ) : (
                    <span aria-hidden="true" className="font-semibold text-[12px] text-ink-3 tabular-nums">
                      {index + 1}
                    </span>
                  )}
                  <span
                    className={cn(
                      'truncate font-semibold text-[13px] transition-colors',
                      active
                        ? 'text-ink'
                        : done
                          ? 'text-ink-2'
                          : open
                            ? 'text-ink-3 group-hover:text-ink-2'
                            : 'text-ink-3/50',
                    )}
                  >
                    {t(STEP_LABEL[step])}
                  </span>
                </span>
              </button>
            </li>
          )
        })}
      </ol>
    </nav>
  )
}

function StepBody({ status, step, onComplete }: { status: OnboardingStatus; step: StepId; onComplete: () => void }) {
  const done = status.steps[step].done
  const last = stepIndex(step) === STEP_ORDER.length - 1
  return (
    <>
      {step === 'downloader' ? (
        <DownloaderStep status={status} />
      ) : step === 'indexer' ? (
        <IndexerStep status={status} />
      ) : (
        <StorageStep status={status} />
      )}
      {done && !last ? (
        <footer className="mt-7 flex items-center justify-end border-line border-t pt-5">
          <button type="button" className={primaryClass} onClick={onComplete}>
            <ContinueLabel />
          </button>
        </footer>
      ) : null}
    </>
  )
}

function ContinueLabel() {
  const { t } = useTranslation()
  return (
    <>
      {t('onboardingContinue')}
      <ArrowRight aria-hidden="true" />
    </>
  )
}

function StepHeading({ title, lead }: { title: string; lead: string }) {
  return (
    <div className="max-w-[62ch]">
      <h2 className="font-bold text-[21px] text-ink tracking-[-0.015em]">{title}</h2>
      <p className="mt-1.5 text-[13.5px] text-ink-3 leading-relaxed">{lead}</p>
    </div>
  )
}

function Caption({ children, tone = 'ready' }: { children: ReactNode; tone?: 'ready' | 'warn' }) {
  return (
    <p className="mt-6 flex items-start gap-2 text-[12.5px] text-ink-2">
      <i
        aria-hidden="true"
        className={cn('mt-[5px] size-2 shrink-0 rounded-full', tone === 'ready' ? 'bg-ready' : 'bg-in-flight')}
      />
      <span className="min-w-0">{children}</span>
    </p>
  )
}

function DoneNote({ children, tone = 'ready' }: { children: ReactNode; tone?: 'ready' | 'warn' }) {
  return (
    <div className={cn(panelClass, 'mt-6 flex items-start gap-2.5 px-4 py-3.5 text-[13.5px] text-ink-2')}>
      <Check
        className={cn('mt-px size-4 shrink-0', tone === 'ready' ? 'text-ready' : 'text-in-flight')}
        aria-hidden="true"
      />
      <span className="min-w-0">{children}</span>
    </div>
  )
}

type RowTone = 'ok' | 'bad' | 'off'

function ConfiguredList({ children }: { children: ReactNode }) {
  return <ul className="mt-2.5 divide-y divide-line overflow-hidden rounded-[14px] border border-line">{children}</ul>
}

function ConfiguredRow({
  icon: Icon,
  title,
  detail,
  tone,
  status,
  badge,
  onCheck,
}: {
  icon: typeof Cloud
  title: string
  detail: string
  tone: RowTone
  status: string
  badge?: string
  onCheck?: () => Promise<void>
}) {
  return (
    <li className="flex items-center gap-3 px-4 py-2.5">
      <Icon className="size-4 shrink-0 text-ink-3" aria-hidden="true" />
      <span className="min-w-0 flex-1">
        <span className="flex items-center gap-2">
          <span className="truncate font-semibold text-[13px] text-ink">{title}</span>
          {badge ? (
            <span className="shrink-0 rounded-full border border-line px-1.5 py-px font-semibold text-[10.5px] text-ink-3">
              {badge}
            </span>
          ) : null}
        </span>
        <span className="block truncate font-mono text-[11.5px] text-ink-3">{detail}</span>
      </span>
      <span className="inline-flex shrink-0 items-center gap-1.5 text-[12px] text-ink-2">
        <i
          aria-hidden="true"
          className={cn(
            'size-2 rounded-full',
            tone === 'ok' && 'bg-ready',
            tone === 'bad' && 'bg-danger',
            tone === 'off' && 'bg-ink-3',
          )}
        />
        {status}
      </span>
      {onCheck ? <HealthCheckButton onCheck={onCheck} /> : null}
    </li>
  )
}

function HealthCheckButton({ onCheck }: { onCheck: () => Promise<void> }) {
  const { t } = useTranslation()
  const [pending, setPending] = useState(false)
  return (
    <button
      type="button"
      aria-label={t('onboardingCheckHealth')}
      title={t('onboardingCheckHealth')}
      disabled={pending}
      onClick={() => {
        setPending(true)
        onCheck()
          .catch((error: unknown) => {
            toast.error(error instanceof Error ? error.message : t('indexerHealthCheckFailed'))
          })
          .finally(() => setPending(false))
      }}
      className="grid size-7 shrink-0 cursor-pointer place-items-center rounded-[8px] text-ink-3 transition-colors hover:bg-glass hover:text-ink disabled:pointer-events-none disabled:opacity-40"
    >
      <RefreshCw className={cn('size-3.5', pending && 'animate-spin')} aria-hidden="true" />
    </button>
  )
}

function healthTone(status: IndexerSummary['healthStatus']): RowTone {
  if (status === 'online') return 'ok'
  if (status === 'offline') return 'bad'
  return 'off'
}

function healthLabel(status: IndexerSummary['healthStatus'], t: (key: string) => string): string {
  if (status === 'online') return t('healthOnline')
  if (status === 'offline') return t('healthOffline')
  return t('healthUnknown')
}

function storageKindLabel(kind: StorageKind, t: (key: string, options?: Record<string, unknown>) => string): string {
  if (isSessionDrive(kind)) return t(`storageDrive_${kind}`)
  return t(
    `storageKind${kind === 's3' ? 'S3' : kind === 'zpan' ? 'Zpan' : kind === 'google_drive' ? 'GoogleDrive' : kind === 'aliyundrive' ? 'AliyunDrive' : 'OneDrive'}`,
  )
}

function storageDetail(storage: StorageSummary, t: (key: string) => string): string {
  const host = (() => {
    try {
      return storage.endpoint ? new URL(storage.endpoint).host : ''
    } catch {
      return storage.endpoint
    }
  })()
  return [storageKindLabel(storage.kind, t), storage.bucket, host].filter(Boolean).join(' · ')
}

function DownloaderStep({ status }: { status: OnboardingStatus }) {
  const { t } = useTranslation()
  const edition = useEdition()
  const account = edition.data?.account ?? null
  const { claim, clearClaim, start } = useCloudClaim(Boolean(account))
  const [mode, setMode] = useState<DownloaderMode>('hosted')
  const [joining, setJoining] = useState(false)
  const downloaders = useDownloaders(joining ? 3_000 : false)
  const gate = useProGate()
  const { done, hosted, selfHostedCount } = status.steps.downloader

  return (
    <>
      <div className="mt-2">
        <StepHeading title={t('onboardingDownloaderTitle')} lead={t('onboardingDownloaderLead')} />
      </div>

      <fieldset aria-label={t('onboardingDownloaderChoice')} className="m-0 mt-6 grid min-w-0 gap-2.5 border-0 p-0">
        <OptionCard
          icon={Cloud}
          active={mode === 'hosted'}
          title={t('onboardingDownloaderHostedTitle')}
          badge={t('onboardingRecommended')}
          description={t('onboardingDownloaderHostedDesc')}
          onClick={() => setMode('hosted')}
        />
        <OptionCard
          icon={Server}
          active={mode === 'self-hosted'}
          title={t('onboardingDownloaderSelfHostedTitle')}
          description={t('onboardingDownloaderSelfHostedDesc')}
          onClick={() => setMode('self-hosted')}
        />
      </fieldset>

      <div className="mt-4">
        {mode === 'hosted' ? (
          done && hosted ? (
            <DoneNote>{t('onboardingDownloaderHostedActive')}</DoneNote>
          ) : (
            <div className={cn(panelClass, 'p-4')}>
              {claim && !account ? null : (
                <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between sm:gap-4">
                  <p className="min-w-0 text-[13.5px] text-ink-2">
                    {account
                      ? t('onboardingHostedConnectedAccount', { name: account.name })
                      : t('onboardingHostedAction')}
                  </p>
                  {account ? null : (
                    <button
                      type="button"
                      className={cn(primaryClass, 'justify-center sm:w-auto')}
                      disabled={start.isPending}
                      onClick={() => start.mutate()}
                    >
                      {t('cloudAccountConnect')}
                    </button>
                  )}
                </div>
              )}
              {claim && !account ? (
                <div className="[&>div]:mx-0 [&>div]:mt-0">
                  <PendingClaim claim={claim} onRestart={clearClaim} />
                </div>
              ) : null}
            </div>
          )
        ) : done && !hosted ? (
          <DoneNote>{t('onboardingDownloaderSelfHostedActive', { count: selfHostedCount })}</DoneNote>
        ) : joining ? (
          <JoinPanel
            target="1"
            nodes={downloaders.data ?? []}
            onIssued={() => undefined}
            onClose={() => setJoining(false)}
            onProRequired={gate.explains}
          />
        ) : (
          <div
            className={cn(
              panelClass,
              'flex flex-col gap-3 p-4 sm:flex-row sm:items-center sm:justify-between sm:gap-4',
            )}
          >
            <p className="min-w-0 text-[13.5px] text-ink-2">{t('onboardingSelfHostedAction')}</p>
            <button
              type="button"
              className={cn(primaryClass, 'justify-center sm:w-auto')}
              onClick={() => setJoining(true)}
            >
              {t('nodesAdd')}
            </button>
          </div>
        )}
      </div>
      {gate.dialog}
    </>
  )
}

function OptionCard({
  icon: Icon,
  active,
  title,
  badge,
  description,
  onClick,
}: {
  icon: typeof Cloud
  active: boolean
  title: string
  badge?: string
  description: string
  onClick: () => void
}) {
  return (
    <button
      type="button"
      aria-pressed={active}
      onClick={onClick}
      className={cn(
        'flex w-full cursor-pointer items-start gap-3 rounded-[14px] border p-4 text-left transition-colors',
        active ? 'border-ink/35 bg-glass-hover' : 'border-line bg-glass/40 hover:bg-glass/70',
      )}
    >
      <Icon className={cn('mt-0.5 size-4 shrink-0', active ? 'text-ink' : 'text-ink-3')} aria-hidden="true" />
      <span className="min-w-0 flex-1">
        <span className="flex flex-wrap items-center gap-x-2 gap-y-1">
          <span className={cn('font-semibold text-[14px]', active ? 'text-ink' : 'text-ink-2')}>{title}</span>
          {badge ? (
            <span className="rounded-full border border-line px-2 py-px font-semibold text-[11px] text-ink-3 leading-4">
              {badge}
            </span>
          ) : null}
        </span>
        <span className="mt-1 block text-[12.5px] text-ink-3 leading-relaxed">{description}</span>
      </span>
      <span
        aria-hidden="true"
        className={cn(
          'mt-0.5 grid size-[18px] shrink-0 place-items-center rounded-full border transition-colors',
          active ? 'border-ink bg-ink text-ground' : 'border-ink/25 text-transparent',
        )}
      >
        <Check className="size-3" />
      </span>
    </button>
  )
}

function IndexerStep({ status }: { status: OnboardingStatus }) {
  const { t } = useTranslation()
  const queryClient = useQueryClient()
  const gate = useProGate()
  const [kind, setKind] = useState<IndexerFormKind>('knaben')
  const [endpoint, setEndpoint] = useState(DEFAULT_ENDPOINTS.knaben)
  const [apiKey, setApiKey] = useState('')
  const [error, setError] = useState<string | null>(null)

  const indexers = useIndexers()
  const configured = (indexers.data ?? []).filter((indexer) => indexer.enabled)
  const needsKey = API_KEY_KINDS.includes(kind)
  const done = status.steps.indexer.done

  const add = useMutation({
    mutationFn: () =>
      createIndexer({
        kind,
        endpoint: endpoint.trim(),
        credentials: needsKey ? { apiKey: apiKey.trim() } : {},
        options: {},
        enabled: true,
      }),
    onSuccess: async () => {
      setError(null)
      setApiKey('')
      toast.success(t('onboardingIndexerAdded'))
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: queryKeys.indexers }),
        queryClient.invalidateQueries({ queryKey: queryKeys.onboarding }),
        queryClient.invalidateQueries({ queryKey: queryKeys.edition }),
      ])
    },
    onError: (cause) => {
      if (gate.explains(cause)) return
      setError(cause instanceof Error ? cause.message : t('onboardingIndexerAddFailed'))
    },
  })

  function handleKindChange(next: IndexerFormKind) {
    setKind(next)
    setEndpoint(DEFAULT_ENDPOINTS[next])
    setError(null)
  }

  function handleSubmit(event: FormEvent) {
    event.preventDefault()
    if (!endpoint.trim()) {
      setError(t('onboardingIndexerEndpointRequired'))
      return
    }
    if (needsKey && !apiKey.trim()) {
      setError(t('onboardingIndexerApiKeyRequired'))
      return
    }
    add.mutate()
  }

  return (
    <>
      <div className="mt-2">
        <StepHeading title={t('onboardingIndexerTitle')} lead={t('onboardingIndexerLead')} />
      </div>

      {done ? (
        <>
          <Caption>{t('onboardingIndexerConfigured', { count: status.steps.indexer.count })}</Caption>
          {configured.length > 0 ? (
            <ConfiguredList>
              {configured.map((indexer) => (
                <ConfiguredRow
                  key={indexer.id}
                  icon={Search}
                  title={t(`onboardingIndexerProvider_${indexer.kind}`, { defaultValue: indexer.kind })}
                  detail={indexer.endpoint}
                  tone={healthTone(indexer.healthStatus)}
                  status={healthLabel(indexer.healthStatus, t)}
                  onCheck={async () => {
                    await checkIndexerHealth(indexer.id)
                    await queryClient.invalidateQueries({ queryKey: queryKeys.indexers })
                  }}
                />
              ))}
            </ConfiguredList>
          ) : null}
        </>
      ) : null}

      {done ? null : (
        <form onSubmit={handleSubmit} noValidate className="mt-6 space-y-5">
          <div>
            <span className={cn(labelClass, 'mb-2 block')}>{t('onboardingIndexerProvider')}</span>
            <div className="flex flex-wrap gap-1.5">
              {INDEXER_KINDS.map((item) => (
                <button
                  key={item}
                  type="button"
                  aria-pressed={kind === item}
                  onClick={() => handleKindChange(item)}
                  className={cn(
                    'cursor-pointer rounded-[9px] border px-3 py-1.5 font-semibold text-[12.5px] transition-colors',
                    kind === item
                      ? 'border-ink/35 bg-glass-hover text-ink'
                      : 'border-line text-ink-2 hover:bg-glass/60 hover:text-ink',
                  )}
                >
                  {t(`onboardingIndexerProvider_${item}`)}
                </button>
              ))}
            </div>
          </div>

          <div className={cn('grid gap-4', needsKey && 'sm:grid-cols-2')}>
            <div className="space-y-1.5">
              <label htmlFor="onboarding-indexer-endpoint" className={cn(labelClass, 'block')}>
                {t('onboardingIndexerEndpoint')}
              </label>
              <Input
                id="onboarding-indexer-endpoint"
                type="url"
                value={endpoint}
                onChange={(event) => setEndpoint(event.target.value)}
                className="font-mono text-base mouse:text-[13px]"
                autoComplete="off"
                spellCheck={false}
              />
            </div>

            {needsKey ? (
              <div className="space-y-1.5">
                <label htmlFor="onboarding-indexer-apikey" className={cn(labelClass, 'block')}>
                  {t('onboardingIndexerApiKey')}
                </label>
                <Input
                  id="onboarding-indexer-apikey"
                  type="password"
                  value={apiKey}
                  onChange={(event) => setApiKey(event.target.value)}
                  className="font-mono text-base mouse:text-[13px]"
                  autoComplete="off"
                  spellCheck={false}
                />
              </div>
            ) : null}
          </div>

          {error ? (
            <p role="alert" className="text-[13px] text-danger">
              {error}
            </p>
          ) : null}

          <div>
            <button type="submit" className={primaryClass} disabled={add.isPending}>
              {t('onboardingAddIndexer')}
            </button>
          </div>
        </form>
      )}
      {gate.dialog}
    </>
  )
}

function StorageStep({ status }: { status: OnboardingStatus }) {
  const { t } = useTranslation()
  const queryClient = useQueryClient()
  const gate = useProGate()
  const storages = useStorages()
  const [wizardOpen, setWizardOpen] = useState(false)
  const configured = (storages.data ?? []).filter((storage) => storage.isEnabled)
  const done = status.steps.storage.done

  async function refreshStorageState() {
    await Promise.all([
      queryClient.invalidateQueries({ queryKey: queryKeys.storages }),
      queryClient.invalidateQueries({ queryKey: queryKeys.onboarding }),
      queryClient.invalidateQueries({ queryKey: queryKeys.edition }),
    ])
  }

  return (
    <>
      <div className="mt-2">
        <StepHeading title={t('onboardingStorageTitle')} lead={t('onboardingStorageLead')} />
      </div>

      {done ? (
        <>
          {status.steps.storage.healthyCount > 0 ? (
            <Caption>
              {t('onboardingStorageConfigured', {
                count: status.steps.storage.count,
                healthy: status.steps.storage.healthyCount,
              })}
            </Caption>
          ) : (
            <Caption tone="warn">{t('onboardingStoragePending', { count: status.steps.storage.count })}</Caption>
          )}
          {configured.length > 0 ? (
            <ConfiguredList>
              {configured.map((storage) => (
                <ConfiguredRow
                  key={storage.id}
                  icon={Database}
                  title={storage.name}
                  detail={storageDetail(storage, t)}
                  tone={healthTone(storage.healthStatus)}
                  status={healthLabel(storage.healthStatus, t)}
                  badge={storage.isDefault ? t('defaultStorage') : undefined}
                  onCheck={async () => {
                    await checkStorageHealth(storage.id)
                    await refreshStorageState()
                  }}
                />
              ))}
            </ConfiguredList>
          ) : null}
        </>
      ) : (
        <div className={cn(panelClass, 'mt-6 flex flex-wrap items-center justify-between gap-4 p-4')}>
          <p className="min-w-0 flex-1 text-[13.5px] text-ink-2">{t('onboardingStorageMissing')}</p>
          <button
            type="button"
            className={cn(primaryClass, 'justify-center sm:w-auto')}
            onClick={() => {
              if (!gate.allowsMore('storages')) return
              setWizardOpen(true)
            }}
          >
            {t('onboardingAddStorage')}
          </button>
        </div>
      )}

      <AddStorageWizard
        open={wizardOpen}
        existingCount={status.steps.storage.count}
        existingStorages={storages.data}
        onOpenChange={setWizardOpen}
        onCreated={() => {
          void refreshStorageState()
        }}
        onScanCreated={() => {
          setWizardOpen(false)
          void refreshStorageState()
        }}
        onEditCreated={() => {
          setWizardOpen(false)
          void refreshStorageState()
        }}
        onCreateError={gate.explains}
      />
      {gate.dialog}
    </>
  )
}

function ReadyPanel() {
  const { t } = useTranslation()
  return (
    <section className="flex flex-col items-center pt-10 text-center sm:pt-16">
      <BrandMark className="size-14" />
      <h2 className="mt-7 font-bold text-[24px] text-ink tracking-[-0.02em]">{t('onboardingReadyTitle')}</h2>
      <p className="mt-2.5 max-w-[440px] text-[13.5px] text-ink-3 leading-relaxed">{t('onboardingReadyBody')}</p>
      <div className="mt-7 flex flex-wrap items-center justify-center gap-2.5">
        <Link to="/films/discover" className={primaryClass}>
          {t('onboardingRequestFirst')}
          <ArrowRight aria-hidden="true" />
        </Link>
        <Link to="/admin" className={quietClass}>
          {t('navAdminOverview')}
        </Link>
      </div>
      <ol className="mt-9 flex flex-wrap items-center justify-center gap-x-6 gap-y-2">
        {STEP_ORDER.map((step) => (
          <li key={step} className="inline-flex items-center gap-1.5 text-[12.5px] text-ink-3">
            <Check className="size-3.5 text-ready" aria-hidden="true" />
            {t(STEP_LABEL[step])}
          </li>
        ))}
      </ol>
    </section>
  )
}
