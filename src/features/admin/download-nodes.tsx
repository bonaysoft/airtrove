import type { HostedDownloadUsage } from '@shared/editions'
import type {
  AdminDownloadTask,
  DownloaderJoinCode,
  DownloaderNodeTotals,
  DownloaderSummary,
} from '@shared/types/acquisition'
import { HOSTED_DOWNLOADER_KIND } from '@shared/types/acquisition'
import type { InstanceLicense } from '@shared/types/platform'
import { type QueryClient, useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import dayjs from 'dayjs'
import { type FormEvent, type ReactNode, useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { Link } from 'react-router'
import { toast } from 'sonner'
import { AdminGlyph, GlyphTile } from '@/features/admin/admin-glyphs'
import {
  nodeName,
  nodeSubtitle,
  nodeVersion,
  RunningDownloadRow,
  storageUploadSpeed,
} from '@/features/admin/admin-nodes'
import {
  AdminSection,
  adminButtonClass,
  adminButtonLightClass,
  adminCardClass,
  DotLabel,
  formatTraffic,
  fromNow,
} from '@/features/admin/admin-ui'
import {
  buildNodeInstallCommand,
  buildNodeUpdateCommand,
  compareVersions,
  NODE_INSTALL_METHODS,
  type NodeInstallMethod,
} from '@/features/admin/node-join'
import { useEdition, useProGate } from '@/features/license/pro-gate'
import { dateLocale } from '@/features/requests/request-status'
import {
  createDownloader,
  deleteDownloader,
  getLicense,
  issueDownloaderJoinCode,
  listDownloaders,
  syncLicense,
  updateDownloader,
} from '@/shared/api'
import { formatSpeed } from '@/shared/lib/format-size'
import { useRunningNodeTasks } from '@/shared/lib/hooks/use-node-task-queries'
import { pollUnlessLive } from '@/shared/lib/live'
import { queryKeys } from '@/shared/lib/query-keys'
import { cn } from '@/shared/lib/utils'
import { ConfirmDeleteButton } from '@/shared/ui/confirm-delete-button'
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/shared/ui/dialog'
import { Input } from '@/shared/ui/input'
import { Switch } from '@/shared/ui/switch'
import { TransferList, TransferSpeeds, transferListClass } from '@/shared/ui/transfer-row'

type Translate = (key: string, options?: Record<string, unknown>) => string

const JOIN_POLL_MS = 3_000
const ACTIVITY_POLL_MS = 10_000

async function invalidateDownloaders(queryClient: QueryClient) {
  await Promise.all([
    queryClient.invalidateQueries({ queryKey: queryKeys.downloaders }),
    queryClient.invalidateQueries({ queryKey: queryKeys.onboarding }),
  ])
}

function useDownloadersWithTotals(refetchInterval: number | false = false) {
  return useQuery({
    queryKey: [...queryKeys.downloaders, 'totals'],
    queryFn: async () => (await listDownloaders({ totals: true })).items,
    refetchInterval: pollUnlessLive(refetchInterval),
  })
}

export function NodesTab({ join, onJoinChange }: { join: string | null; onJoinChange: (join: string | null) => void }) {
  const { t } = useTranslation()
  const first = useDownloadersWithTotals()
  const busy = (first.data ?? []).some((item) => (item.activity?.activeCount ?? 0) > 0)
  const downloaders = useDownloadersWithTotals(join ? JOIN_POLL_MS : busy ? ACTIVITY_POLL_MS : false)
  const running = useRunningNodeTasks()
  const [editing, setEditing] = useState<DownloaderSummary | null>(null)
  const [joiningId, setJoiningId] = useState<string | null>(null)
  const gate = useProGate()
  const items = downloaders.data ?? []
  const hosted = items.find((item) => item.kind === HOSTED_DOWNLOADER_KIND) ?? null
  const own = items.filter((item) => item.kind !== HOSTED_DOWNLOADER_KIND)
  const tasks = running.data?.items ?? []
  const latest = own
    .map(nodeVersion)
    .filter((version): version is string => version !== null)
    .sort(compareVersions)
    .at(-1)
  const takesOver = (node: DownloaderSummary) =>
    items.find((item) => item.id !== node.id && item.enabled && item.healthStatus === 'online') ?? null

  return (
    <>
      {hosted ? (
        <AdminSection title={t('hostedDownload')}>
          <HostedCard node={hosted} tasks={tasks.filter((task) => task.downloaderId === hosted.id)} />
        </AdminSection>
      ) : null}
      <AdminSection
        title={t('nodesOwn')}
        actions={
          <Link
            to="?join=1"
            className={adminButtonLightClass}
            onClick={(event) => {
              if (!gate.allowsMore('downloadNodes')) event.preventDefault()
            }}
          >
            <AdminGlyph name="plus" />
            {t('nodesAdd')}
          </Link>
        }
      >
        {join ? (
          <JoinPanel
            key={join}
            target={join}
            nodes={items}
            onIssued={setJoiningId}
            onClose={() => {
              setJoiningId(null)
              onJoinChange(null)
            }}
            onProRequired={gate.explains}
          />
        ) : null}
        {downloaders.isLoading ? <p className="text-[14px] text-ink-3">{t('loading')}</p> : null}
        {downloaders.isSuccess && own.length === 0 && !join ? (
          <p className={cn(adminCardClass, 'text-[14px] text-ink-3')}>{t('nodesNone')}</p>
        ) : null}
        <div className="grid gap-3">
          {own
            .filter((node) => !(join && node.id === joiningId && node.node === null))
            .map((node) => (
              <NodeCard
                key={node.id}
                node={node}
                tasks={tasks.filter((task) => task.downloaderId === node.id)}
                latest={latest ?? null}
                takesOver={takesOver(node)}
                onEdit={() => setEditing(node)}
              />
            ))}
        </div>
      </AdminSection>
      {downloaders.isSuccess && !hosted ? (
        <AdminSection title={t('hostedDownload')}>
          <HostedPlan />
        </AdminSection>
      ) : null}
      <EditNodeDialog node={editing} onClose={() => setEditing(null)} />
      {gate.dialog}
    </>
  )
}

function useLicense() {
  const queryClient = useQueryClient()
  const { t } = useTranslation()
  const license = useQuery({ queryKey: queryKeys.license, queryFn: getLicense })
  const sync = useMutation({
    mutationFn: syncLicense,
    onSuccess: async (next) => {
      queryClient.setQueryData<InstanceLicense>(queryKeys.license, next)
      await invalidateDownloaders(queryClient)
      toast.success(t('licenseSynced'))
    },
    onError: (error) => toast.error(error instanceof Error ? error.message : t('licenseSyncFailed')),
  })
  return { license, sync }
}

function HostedCard({ node, tasks }: { node: DownloaderSummary; tasks: AdminDownloadTask[] }) {
  const { t, i18n } = useTranslation()
  const { license, sync } = useLicense()
  const edition = useEdition()
  const account = edition.data?.account
  const syncedAt = license.data?.syncedAt
  const usage = edition.data?.hostedDownload
  const attachmentError = hostedAttachmentError(node)
  const purchaseUrl = edition.data?.hostedPurchaseUrl
  const terms = usage
    ? [
        account?.name ?? null,
        usage.allowanceBytes !== null
          ? t('hostedMonthlyAllowance', { size: formatTraffic(usage.allowanceBytes) })
          : null,
      ].filter(Boolean)
    : []
  return (
    <div className={cn('rounded-2xl border border-line bg-ground-raise p-4', !node.enabled && 'opacity-70')}>
      <div className="flex flex-wrap items-center gap-3.5">
        <GlyphTile name="cloud" />
        <div className="min-w-0 flex-1">
          <b className="block font-semibold text-[17px] text-ink">{t('hostedDownload')}</b>
          <small className="mt-0.5 block text-[13px] text-ink-3">
            {(terms.length
              ? terms
              : [syncedAt ? t('licenseSyncedAt', { time: fromNow(syncedAt, i18n.language) }) : null]
            )
              .filter(Boolean)
              .join(' · ') || t('hostedDownloadManaged')}
          </small>
        </div>
        {node.enabled && node.healthStatus === 'online' ? (
          <span className="shrink-0 text-[13px]">
            <TransferSpeeds downloadBps={node.activity?.downloadBps ?? 0} uploadBps={storageUploadSpeed(tasks)} />
          </span>
        ) : null}
        <DotLabel tone={hostedTone(node)}>{hostedStatus(node, t)}</DotLabel>
        <button type="button" className={adminButtonClass} disabled={sync.isPending} onClick={() => sync.mutate()}>
          <AdminGlyph name="refresh" />
          {t('licenseRefresh')}
        </button>
        {purchaseUrl ? (
          <a href={purchaseUrl} target="_blank" rel="noreferrer" className={adminButtonClass}>
            {t('hostedBuyTraffic')}
          </a>
        ) : null}
      </div>
      {usage?.refusal && node.enabled ? (
        <p
          role="status"
          className="mt-3 flex gap-2 rounded-[10px] bg-glass p-3 text-[13px] text-in-flight leading-normal"
        >
          <AdminGlyph name="alert" className="mt-0.5 shrink-0" />
          {t(`hostedRefusal_${usage.refusal}`)}
        </p>
      ) : null}
      {usage && node.enabled ? <HostedUsage usage={usage} /> : null}
      <p className="mt-2.5 text-[12px] text-ink-3 leading-normal">
        {node.enabled ? t('hostedDownloadManaged') : t('hostedDownloadEnded')}
      </p>
      {attachmentError ? (
        <p role="status" className="mt-1 text-[12px] text-in-flight leading-normal">
          {t(`hostedAttachmentError_${attachmentError}`)}
        </p>
      ) : null}
      {tasks.length > 0 ? (
        <TransferList className="-mx-3 mt-3 border-line border-t">
          {tasks.map((task) => (
            <RunningDownloadRow key={task.id} task={task} />
          ))}
        </TransferList>
      ) : null}
    </div>
  )
}

function HostedUsage({ usage }: { usage: HostedDownloadUsage }) {
  const { t, i18n } = useTranslation()
  const allowance = usage.allowanceBytes
  const share = allowance ? Math.min(1, usage.usedBytes / allowance) : 0
  return (
    <div className="mt-[18px]">
      <div className="flex flex-wrap justify-between gap-2 text-[13px] text-ink-2">
        <span>{t('hostedUsedThisMonth', { size: formatTraffic(usage.usedBytes) })}</span>
        {allowance !== null ? (
          <span className="tabular-nums">{t('hostedAllowanceOf', { size: formatTraffic(allowance) })}</span>
        ) : null}
      </div>
      {allowance !== null ? (
        <div aria-hidden="true" className="mt-2 flex h-2.5 overflow-hidden rounded-[5px] bg-glass">
          <i
            className={cn('block h-full', share >= 1 ? 'bg-in-flight' : 'bg-ink-2')}
            style={{ width: `${share * 100}%` }}
          />
        </div>
      ) : null}
      <p className="mt-2.5 text-[12px] text-ink-3 leading-normal">
        {t('hostedUsageFootnote', { date: shortDay(usage.resetsAt, i18n.language, t) })}
      </p>
    </div>
  )
}

function calendarDay(value: string) {
  return dayjs(value.slice(0, 10))
}

function shortDay(value: string, language: string, t: Translate): string {
  return calendarDay(value).locale(dateLocale(language)).format(t('requestDayFormat'))
}

const ATTACHMENT_ERRORS = ['no-node-available', 'attachment-revoked'] as const

function hostedAttachmentError(node: DownloaderSummary): string | null {
  if (!node.enabled || node.healthStatus === 'online' || node.attachment?.status !== 'failed') return null
  const error = node.attachment.error
  return ATTACHMENT_ERRORS.find((known) => known === error) ?? 'other'
}

function hostedTone(node: DownloaderSummary): 'ok' | 'warn' | 'off' {
  if (!node.enabled) return 'off'
  if (node.healthStatus === 'online') return 'ok'
  return node.attachment?.status === 'pending' ? 'warn' : 'off'
}

function hostedStatus(node: DownloaderSummary, t: Translate): string {
  if (!node.enabled) return t('hostedEndedShort')
  const active = node.activity?.activeCount ?? 0
  if (node.healthStatus === 'online') {
    return active > 0 ? t('hostedDownloading', { count: active }) : t('overviewNode_online')
  }
  const attachment = node.attachment?.status
  if (attachment === 'failed' || attachment === 'pending') return t(`hostedAttachment_${attachment}`)
  return t(`overviewNode_${node.healthStatus}`)
}

function HostedPlan() {
  const { t } = useTranslation()
  const { license, sync } = useLicense()
  const [offering, setOffering] = useState(false)
  const connected = Boolean(license.data?.account)
  return (
    <div className="grid items-center gap-5 rounded-2xl border border-line bg-[linear-gradient(135deg,color-mix(in_srgb,var(--brand)_7%,transparent),color-mix(in_srgb,var(--brand)_2%,transparent))] p-4 sm:grid-cols-[1fr_auto]">
      <div>
        <b className="font-semibold text-[18px] text-ink">{t('hostedPlanTitle')}</b>
        <p className="mt-1.5 max-w-[64ch] text-[14px] text-ink-2 leading-relaxed">{t('hostedPlanBody')}</p>
      </div>
      <div className="flex flex-wrap gap-2">
        {!license.data ? null : connected ? (
          <>
            <button type="button" className={adminButtonClass} disabled={sync.isPending} onClick={() => sync.mutate()}>
              {t('hostedPlanSync')}
            </button>
            <button type="button" className={adminButtonLightClass} onClick={() => setOffering(true)}>
              {t('hostedPlanStart')}
            </button>
          </>
        ) : (
          <Link to="/admin/site" className={adminButtonClass}>
            {t('cloudAccountConnect')}
          </Link>
        )}
      </div>
      <HostedOfferDialog open={offering} onClose={() => setOffering(false)} />
    </div>
  )
}

function HostedOfferDialog({ open, onClose }: { open: boolean; onClose: () => void }) {
  const { t } = useTranslation()
  const edition = useEdition()
  const purchaseUrl = edition.data?.hostedPurchaseUrl
  const isPro = edition.data?.edition === 'pro'
  return (
    <Dialog open={open} onOpenChange={(next) => (next ? null : onClose())}>
      <DialogContent className="sm:max-w-[480px]">
        <DialogHeader>
          <DialogTitle>{t('hostedOfferTitle')}</DialogTitle>
          <DialogDescription className="leading-relaxed">{t('hostedOfferBody')}</DialogDescription>
        </DialogHeader>
        <ul className="flex flex-col gap-2 text-[14px] text-ink">
          {['hostedOfferFree', 'hostedOfferUsage', 'hostedOfferOwnNode', isPro ? null : 'hostedOfferPro']
            .filter(Boolean)
            .map((key) => (
              <li key={key} className="flex gap-2.5">
                <AdminGlyph name="check" className="mt-0.5 text-ready" />
                <span>{t(key as string)}</span>
              </li>
            ))}
        </ul>
        <div className="flex flex-wrap items-center justify-end gap-2">
          {isPro ? null : (
            <Link to="/admin/site" className={adminButtonClass} onClick={onClose}>
              {t('proLearnMore')}
            </Link>
          )}
          {purchaseUrl ? (
            <a href={purchaseUrl} target="_blank" rel="noreferrer" className={adminButtonLightClass}>
              {t('hostedOfferBuy')}
            </a>
          ) : null}
        </div>
      </DialogContent>
    </Dialog>
  )
}

function NodeCard({
  node,
  tasks,
  latest,
  takesOver,
  onEdit,
}: {
  node: DownloaderSummary
  tasks: AdminDownloadTask[]
  latest: string | null
  takesOver: DownloaderSummary | null
  onEdit: () => void
}) {
  const { t, i18n } = useTranslation()
  const online = node.healthStatus === 'online'
  const joined = node.node !== null
  const subtitle = nodeSubtitle(node, t)
  const lastSeen = node.node?.lastSeenAt ?? null
  const version = nodeVersion(node)
  const outdated = version !== null && latest !== null && compareVersions(version, latest) < 0
  const activity = node.activity
  const totals = online ? (node.totals ?? null) : null
  const [showUpdate, setShowUpdate] = useState(false)
  const name = nodeName(node, t)
  return (
    <article aria-label={name} className={cn(transferListClass, 'px-3 py-3')}>
      <div className="flex items-center gap-x-4">
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-3">
            <h3 className="truncate font-semibold text-[15px] text-ink">{name}</h3>
            <DotLabel tone={online && node.enabled ? 'ok' : 'off'}>
              {!node.enabled
                ? t('nodeDisabled')
                : online
                  ? t('overviewNode_online')
                  : node.healthStatus === 'offline' && lastSeen
                    ? t('overviewNodeOfflineSince', { when: fromNow(lastSeen, i18n.language) })
                    : t(`overviewNode_${node.healthStatus}`)}
            </DotLabel>
          </div>
          {subtitle ? <p className="truncate text-[12px] text-ink-3">{subtitle}</p> : null}
        </div>
        {online && node.enabled ? (
          <span className="shrink-0 text-[13px] max-sm:[&>span]:flex-col max-sm:[&>span]:items-end">
            <TransferSpeeds
              downloadBps={totals?.downloadBps ?? activity?.downloadBps ?? 0}
              uploadBps={storageUploadSpeed(tasks)}
            />
          </span>
        ) : null}
        <button
          type="button"
          aria-label={t('nodeEdit', { name })}
          onClick={onEdit}
          className="grid size-8 shrink-0 place-items-center rounded-lg text-ink-3 transition-colors hover:bg-glass hover:text-ink"
        >
          <AdminGlyph name="edit" />
        </button>
      </div>
      {online && tasks.length > 0 ? (
        <TransferList className="-mx-3 mt-3 border-line border-y">
          {tasks.map((task) => (
            <RunningDownloadRow key={task.id} task={task} />
          ))}
        </TransferList>
      ) : null}
      {!joined ? (
        <NodeNote
          actions={
            <>
              <Link to={`?join=${node.id}`} className={adminButtonClass}>
                {t('nodeShowJoinCommand')}
              </Link>
              <RemoveNodeButton node={node} />
            </>
          }
        >
          {t('nodeNotJoined')}
        </NodeNote>
      ) : online ? (
        <NodeFacts node={node} totals={totals} idle={tasks.length === 0} />
      ) : (
        <NodeNote
          actions={
            <>
              {outdated ? (
                <button type="button" className={adminButtonClass} onClick={() => setShowUpdate((value) => !value)}>
                  {t('nodeShowUpdate')}
                </button>
              ) : null}
              <RemoveNodeButton node={node} />
            </>
          }
        >
          {takesOver ? t('nodeOfflineHandoff', { name: nodeName(takesOver, t) }) : t('nodeOfflineNoHandoff')}
          {(activity?.unfinishedCount ?? 0) > 0
            ? ` ${t('nodeOfflineWaiting', { count: activity?.unfinishedCount })}`
            : null}
          {outdated ? ` ${outdatedText(version, latest, t)}` : null}
        </NodeNote>
      )}
      {online && outdated ? (
        <NodeNote
          actions={
            <button type="button" className={adminButtonClass} onClick={() => setShowUpdate((value) => !value)}>
              {t('nodeShowUpdate')}
            </button>
          }
        >
          {outdatedText(version, latest, t)}
        </NodeNote>
      ) : null}
      {showUpdate ? <CommandBlock command={buildNodeUpdateCommand()} className="mt-3" /> : null}
    </article>
  )
}

function NodeFacts({
  node,
  totals,
  idle,
}: {
  node: DownloaderSummary
  totals: DownloaderNodeTotals | null
  idle: boolean
}) {
  const { t } = useTranslation()
  const capabilities = node.node?.capabilities ?? []
  const facts: Array<[string, string]> = [
    [t('nodeFigureWeek'), formatTraffic(node.activity?.weekBytes ?? 0)],
    ...(totals ? totalFacts(totals, t) : []),
  ]
  return (
    <div className="mt-2.5 text-[12px]">
      {idle ? <p className="mb-1.5 text-[13px] text-ink-2">{t('overviewNodeIdle')}</p> : null}
      <dl className="flex flex-wrap gap-x-4 gap-y-1">
        {facts.map(([label, value]) => (
          <div key={label} className="flex gap-1.5">
            <dt className="text-ink-3">{label}</dt>
            <dd className="text-ink-2 tabular-nums">{value}</dd>
          </div>
        ))}
        {capabilities.length > 0 ? (
          <div className="flex gap-1.5">
            <dt className="text-ink-3">{t('nodeCapabilities')}</dt>
            <dd>
              <ul className="flex flex-wrap gap-x-2 text-ink-2" aria-label={t('nodeCapabilities')}>
                {capabilities.map((capability) => (
                  <li key={capability}>{t(`nodeCapability_${capability}`, { defaultValue: capability })}</li>
                ))}
              </ul>
            </dd>
          </div>
        ) : null}
      </dl>
    </div>
  )
}

function outdatedText(version: string | null, latest: string | null, t: Translate) {
  return t('nodeOutdated', { version: `v${version}`, latest: `v${latest}` })
}

function totalFacts(totals: DownloaderNodeTotals, t: Translate): Array<[string, string]> {
  const disk =
    totals.diskFreeBytes === null
      ? null
      : totals.diskTotalBytes === null
        ? formatTraffic(totals.diskFreeBytes)
        : t('nodeDiskFreeOf', {
            free: formatTraffic(totals.diskFreeBytes),
            total: formatTraffic(totals.diskTotalBytes),
          })
  const concurrency =
    totals.maxConcurrentTasks === null
      ? null
      : totals.maxConcurrentTasks === 0
        ? t('nodeConcurrencyUnlimited')
        : String(totals.maxConcurrentTasks)
  return [
    [t('nodeTotalsWaiting'), String(totals.waitingCount)],
    [t('nodeTotalsStopped'), String(totals.stoppedCount)],
    [t('nodeTotalsSeeding'), formatSpeed(totals.uploadBps)],
    ...(disk === null ? [] : ([[t('nodeTotalsDiskFree'), disk]] as Array<[string, string]>)),
    ...(concurrency === null ? [] : ([[t('nodeTotalsConcurrency'), concurrency]] as Array<[string, string]>)),
  ]
}

function NodeNote({ children, actions }: { children: ReactNode; actions?: ReactNode }) {
  return (
    <div className="mt-2 flex flex-wrap items-center justify-between gap-x-4 gap-y-2">
      <p className="max-w-[60ch] text-[13px] text-ink-2">{children}</p>
      {actions ? <div className="flex flex-wrap gap-2">{actions}</div> : null}
    </div>
  )
}

function RemoveNodeButton({ node, onRemoved }: { node: DownloaderSummary; onRemoved?: () => void }) {
  const { t } = useTranslation()
  const remove = useRemoveNode()
  return (
    <ConfirmDeleteButton
      label={t('nodeRemove')}
      title={t('deleteDownloaderConfirmTitle')}
      description={t('deleteDownloaderConfirmDescription', { name: nodeName(node, t) })}
      triggerClassName={cn(adminButtonClass, 'text-danger')}
      onConfirm={async () => {
        await remove(node.id)
        onRemoved?.()
      }}
    />
  )
}

function useRemoveNode() {
  const { t } = useTranslation()
  const queryClient = useQueryClient()
  return async (id: string) => {
    try {
      await deleteDownloader(id)
      queryClient.setQueryData<DownloaderSummary[]>(queryKeys.downloaders, (current = []) =>
        current.filter((item) => item.id !== id),
      )
      void queryClient.invalidateQueries({ queryKey: queryKeys.onboarding })
      toast.success(t('downloaderDeleted'))
    } catch (error) {
      toast.error(error instanceof Error ? error.message : t('downloaderDeleteFailed'))
      throw error
    }
  }
}

export function JoinPanel({
  target,
  nodes,
  onIssued,
  onClose,
  onProRequired,
}: {
  target: string
  nodes: DownloaderSummary[]
  onIssued: (downloaderId: string) => void
  onClose: () => void
  onProRequired: (error: unknown) => boolean
}) {
  const { t } = useTranslation()
  const queryClient = useQueryClient()
  const [method, setMethod] = useState<NodeInstallMethod>('docker')
  const [issued, setIssued] = useState<{ downloaderId: string; created: boolean; code: DownloaderJoinCode } | null>(
    null,
  )
  const [error, setError] = useState<string | null>(null)
  const started = useRef(false)
  const announced = useRef(false)
  const refusal = useRef({ onProRequired, onClose })
  refusal.current = { onProRequired, onClose }

  useEffect(() => {
    if (started.current) return
    started.current = true
    void (async () => {
      try {
        const pending = target === '1' ? await unjoinedPending() : null
        const created =
          target === '1' && !pending
            ? await createDownloader({
                kind: 'agent',
                options: {},
                enabled: true,
              })
            : null
        const downloaderId = created?.id ?? pending ?? target
        if (target === '1') writePending(downloaderId)
        const code = await issueDownloaderJoinCode(downloaderId)
        setIssued({ downloaderId, created: target === '1', code })
        onIssued(downloaderId)
        await queryClient.invalidateQueries({ queryKey: queryKeys.downloaders })
      } catch (cause) {
        if (refusal.current.onProRequired(cause)) refusal.current.onClose()
        else setError(cause instanceof Error ? cause.message : t('joinCodeIssueFailed'))
      }
    })()
  }, [target, queryClient, t, onIssued])

  const joined = issued ? nodes.find((node) => node.id === issued.downloaderId)?.node : null
  useEffect(() => {
    if (!joined || announced.current) return
    announced.current = true
    writePending(null)
    toast.success(t('nodeJoined', { name: joined.nodeName ?? t('overviewUnnamedNode') }))
    void queryClient.invalidateQueries({ queryKey: queryKeys.onboarding })
    onClose()
  }, [joined, onClose, queryClient, t])

  async function cancel() {
    if (issued?.created && !joined) {
      await deleteDownloader(issued.downloaderId).catch(() => undefined)
      writePending(null)
      await queryClient.invalidateQueries({ queryKey: queryKeys.downloaders })
    }
    onClose()
  }

  const command = issued ? buildNodeInstallCommand(method, issued.code) : null
  return (
    <section aria-label={t('nodesAdd')} className={cn(adminCardClass, 'mb-3.5')}>
      <div className="mb-4 flex flex-wrap items-center gap-3">
        <b className="font-semibold text-[16px] text-ink">{t('nodesAdd')}</b>
        <span className="flex-1 text-[13px] text-ink-3 max-sm:order-last max-sm:basis-full">{t('nodesAddHint')}</span>
        <button type="button" className={cn(adminButtonClass, 'ml-auto')} onClick={() => void cancel()}>
          {t('cancel')}
        </button>
      </div>
      <div className="mb-3 overflow-x-auto">
        <fieldset
          aria-label={t('nodesInstallMethod')}
          className="m-0 min-w-0 border-0 inline-flex rounded-[10px] bg-glass p-[3px]"
        >
          {NODE_INSTALL_METHODS.map((value) => (
            <button
              key={value}
              type="button"
              aria-pressed={method === value}
              onClick={() => setMethod(value)}
              className="h-8 whitespace-nowrap rounded-lg px-3.5 font-semibold text-[14px] text-ink-2 aria-pressed:bg-glass-hover aria-pressed:text-ink"
            >
              {t(`nodesInstall_${value}`)}
            </button>
          ))}
        </fieldset>
      </div>
      {method === 'synology' || method === 'binary' ? (
        <p className="mb-2.5 text-[13px] text-ink-2">{t(`nodesInstall_${method}Hint`)}</p>
      ) : null}
      {error ? (
        <p role="alert" className="text-[14px] text-danger">
          {error}
        </p>
      ) : command ? (
        <CommandBlock command={command} />
      ) : (
        <p className="text-[14px] text-ink-3">{t('loading')}</p>
      )}
      {command ? (
        <div className="mt-3.5 flex items-center gap-3 rounded-xl bg-in-flight/10 px-4 py-3.5 text-[14px] text-ink">
          <span className="size-2.5 shrink-0 animate-pulse rounded-full bg-in-flight" aria-hidden="true" />
          {t('nodesWaiting')}
          <span className="text-ink-3 max-sm:hidden">{t('nodesWaitingHint')}</span>
        </div>
      ) : null}
    </section>
  )
}

const PENDING_NODE_KEY = 'pendingNode'

function writePending(id: string | null) {
  try {
    if (id) window.sessionStorage.setItem(PENDING_NODE_KEY, id)
    else window.sessionStorage.removeItem(PENDING_NODE_KEY)
  } catch {}
}

async function unjoinedPending(): Promise<string | null> {
  let id: string | null = null
  try {
    id = window.sessionStorage.getItem(PENDING_NODE_KEY)
  } catch {
    return null
  }
  if (!id) return null
  const current = (await listDownloaders()).items.find((item) => item.id === id)
  if (current && current.node === null) return id
  writePending(null)
  return null
}

function CommandBlock({ command, className }: { command: string; className?: string }) {
  const { t } = useTranslation()
  return (
    <div className={cn('relative rounded-xl border border-line bg-ground p-4 pr-24', className)}>
      <pre className="overflow-x-auto">
        <code className="font-medium font-mono text-[13px] text-ink leading-[1.8]">{command}</code>
      </pre>
      <button
        type="button"
        className={cn(adminButtonClass, 'absolute top-3 right-3')}
        onClick={() => {
          void navigator.clipboard?.writeText(command)
          toast.success(t('copied'))
        }}
      >
        <AdminGlyph name="copy" />
        {t('copy')}
      </button>
    </div>
  )
}

function EditNodeDialog({ node, onClose }: { node: DownloaderSummary | null; onClose: () => void }) {
  const { t } = useTranslation()
  const queryClient = useQueryClient()
  const [name, setName] = useState('')
  const [enabled, setEnabled] = useState(true)
  const [saving, setSaving] = useState(false)
  useEffect(() => {
    setName(node?.description ?? '')
    setEnabled(node?.enabled ?? true)
  }, [node])

  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (!node) return
    setSaving(true)
    try {
      await updateDownloader(node.id, { description: name.trim() || null, enabled })
      await invalidateDownloaders(queryClient)
      toast.success(t('downloaderUpdated'))
      onClose()
    } catch (error) {
      toast.error(error instanceof Error ? error.message : t('downloaderUpdateFailed'))
    } finally {
      setSaving(false)
    }
  }

  return (
    <Dialog open={node !== null} onOpenChange={(open) => (open ? null : onClose())}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>{t('editDownloader')}</DialogTitle>
          <DialogDescription>{t('editDownloaderDescription')}</DialogDescription>
        </DialogHeader>
        {node ? (
          <form onSubmit={save} className="flex flex-col gap-4">
            <div className="flex flex-col gap-1.5 text-[13px] text-ink-2">
              <label htmlFor="node-name">{t('downloaderName')}</label>
              <Input
                id="node-name"
                value={name}
                onChange={(event) => setName(event.target.value)}
                placeholder={node.node?.nodeName ?? t('downloaderNamePlaceholder')}
              />
            </div>
            <div className="flex items-center justify-between gap-3">
              <div>
                <label htmlFor="node-enabled" className="font-medium text-[14px] text-ink">
                  {t('enabled')}
                </label>
                <div className="text-[12px] text-ink-3">{t('downloaderEnabledHint')}</div>
              </div>
              <Switch id="node-enabled" checked={enabled} onCheckedChange={setEnabled} />
            </div>
            <div className="flex items-center justify-between gap-2">
              <RemoveNodeButton node={node} onRemoved={onClose} />
              <button type="submit" className={adminButtonLightClass} disabled={saving}>
                {t('save')}
              </button>
            </div>
          </form>
        ) : null}
      </DialogContent>
    </Dialog>
  )
}
