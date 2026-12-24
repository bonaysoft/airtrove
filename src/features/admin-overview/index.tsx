import { HOSTED_DOWNLOADER_KIND } from '@shared/types/acquisition'
import { useQuery } from '@tanstack/react-query'
import { useTranslation } from 'react-i18next'
import { Link } from 'react-router'
import { BrandMark } from '@/app/app-shell/app-sidebar'
import {
  AdminBar,
  AdminMain,
  adminButtonClass,
  formatSize,
  formatSpeed,
  fromNow,
  storageCapacity,
} from '@/features/admin/admin-ui'
import { listMembers, listNodeTasks } from '@/shared/api'
import { useAppRuntimeConfig, useIndexers, useMediaSources } from '@/shared/lib/hooks/use-admin-queries'
import { useDownloaders } from '@/shared/lib/hooks/use-downloader-queries'
import { useInstanceVersion } from '@/shared/lib/hooks/use-instance-version'
import { useRunningNodeTasks } from '@/shared/lib/hooks/use-node-task-queries'
import { useStorageScans, useStorages, useStorageUsage } from '@/shared/lib/hooks/use-storage-queries'
import { queryKeys } from '@/shared/lib/query-keys'
import { type DiagramNode, type OverviewActivity, OverviewDiagram } from './overview-diagram'

type QueryState = { isPending: boolean; isError: boolean }
type Health = 'online' | 'offline' | 'unknown'

export function AdminOverviewPage() {
  const { t, i18n } = useTranslation()
  const version = useInstanceVersion()
  const runtime = useAppRuntimeConfig()
  const sources = useMediaSources()
  const indexers = useIndexers()
  const downloaders = useDownloaders()
  const storages = useStorages()
  const usage = useStorageUsage()
  const memberQuery = useQuery({ queryKey: queryKeys.members.root, queryFn: listMembers })
  const tasks = useRunningNodeTasks(false)
  const scans = useStorageScans()
  const completed = useQuery({
    queryKey: queryKeys.nodeTasks.list({ group: 'completed', pageSize: 10 }),
    queryFn: () => listNodeTasks({ group: 'completed', page: 1, pageSize: 10 }),
  })

  const enabledSources = sources.data?.filter((item) => item.enabled) ?? []
  const enabledIndexers = indexers.data?.filter((item) => item.enabled) ?? []
  const enabledNodes =
    downloaders.data?.filter((item) => item.enabled && (item.node || item.kind === HOSTED_DOWNLOADER_KIND)) ?? []
  const enabledStorages = storages.data?.filter((item) => item.isEnabled) ?? []
  const members = [...(memberQuery.data ?? [])].sort((a, b) =>
    (b.lastActiveAt ?? '').localeCompare(a.lastActiveAt ?? ''),
  )

  const queryStatus = (...queries: QueryState[]): DiagramNode['status'] | undefined => {
    if (queries.some((query) => query.isError)) return { label: t('overviewGraphUnavailable'), tone: 'unknown' }
    if (queries.some((query) => query.isPending)) return { label: t('loading'), tone: 'unknown' }
  }
  const healthStatus = (statuses: Health[]): DiagramNode['status'] => {
    const offline = statuses.filter((status) => status === 'offline').length
    if (offline) return { label: t('overviewGraphOffline', { count: offline }), tone: 'error' }
    if (statuses.includes('unknown') || !statuses.length) {
      return { label: t('overviewGraphUnchecked'), tone: 'unknown' }
    }
    return { label: t('overviewGraphHealthy'), tone: 'ready' }
  }

  const setup = { label: t('overviewGraphSetup'), tone: 'setup' } as const
  const configuredSources = runtime.data ? Object.values(runtime.data).filter((source) => source.configured).length : 0
  const metadataStatus =
    queryStatus(runtime, sources) ??
    (configuredSources || enabledSources.length
      ? healthStatus([
          ...enabledSources.map((source) => source.healthStatus),
          ...(configuredSources > enabledSources.length ? ['unknown' as const] : []),
        ])
      : setup)

  const running = (tasks.data?.items ?? []).filter((task) => task.status === 'running')
  const uploadBps = running.reduce(
    (sum, task) =>
      sum +
      (task.stage === 'uploading' &&
      enabledNodes.some((node) => node.id === task.downloaderId && node.healthStatus === 'online')
        ? task.storageUploadBps
        : 0),
    0,
  )
  const downloadBps = enabledNodes.reduce((sum, node) => sum + (node.activity?.downloadBps ?? 0), 0)
  const nodeHealth = healthStatus(enabledNodes.map((node) => node.healthStatus))
  const nodeStatus =
    queryStatus(downloaders) ??
    (!enabledNodes.length
      ? setup
      : downloadBps > 0 && nodeHealth.tone !== 'error'
        ? { label: formatSpeed(downloadBps), tone: 'active' as const }
        : nodeHealth)
  const quotas = (usage.data?.storages ?? [])
    .filter((report) => enabledStorages.some((storage) => storage.id === report.storageId))
    .map(storageCapacity)
  const storageHealth = healthStatus(enabledStorages.map((storage) => storage.healthStatus))
  const used = quotas.reduce((sum, quota) => sum + quota.usedBytes, 0)
  const storageStatus =
    queryStatus(storages) ??
    (!enabledStorages.length
      ? setup
      : storageHealth.tone === 'error'
        ? storageHealth
        : quotas.some((quota) => quota.nearlyFull)
          ? { label: t('capacityNearlyFull'), tone: 'active' as const }
          : quotas.length
            ? { label: t('overviewGraphStorageUsed', { size: formatSize(used) }), tone: storageHealth.tone }
            : storageHealth)

  const nodes: DiagramNode[] = [
    {
      id: 'members',
      title: t('navAdminUsers'),
      to: '/admin/users',
      status: queryStatus(memberQuery) ?? {
        label: t('overviewGraphMembers', { count: members.length }),
        tone: 'unknown',
      },
    },
    {
      id: 'core',
      title: 'Airtrove',
      to: '/admin/site',
      status: queryStatus(runtime) ?? { label: t('overviewGraphRunning'), tone: 'ready' },
    },
    { id: 'metadata', title: t('overviewGraphMetadata'), to: '/admin/media-sources', status: metadataStatus },
    {
      id: 'indexers',
      title: t('overviewGraphIndexers'),
      to: '/admin/indexers',
      status:
        queryStatus(indexers) ??
        (enabledIndexers.length ? healthStatus(enabledIndexers.map((item) => item.healthStatus)) : setup),
    },
    { id: 'downloads', title: t('overviewUnnamedNode'), to: '/admin/downloaders', status: nodeStatus },
    { id: 'storage', title: t('navAdminStorages'), to: '/admin/storages', status: storageStatus },
  ]

  const activity: OverviewActivity[] = []
  for (const source of enabledSources) {
    if (!source.healthCheckedAt || source.healthStatus === 'unknown') continue
    const name = source.description || source.kind
    activity.push({
      id: source.id,
      edge: 'metadata',
      at: Date.parse(source.healthCheckedAt),
      failure: source.healthStatus === 'offline',
      label: t(source.healthStatus === 'offline' ? 'overviewGraphCheckFailed' : 'overviewGraphCheckPassed', { name }),
    })
  }
  for (const indexer of enabledIndexers) {
    if (!indexer.healthCheckedAt || indexer.healthStatus === 'unknown') continue
    const name = indexer.description || indexer.kind
    activity.push({
      id: indexer.id,
      edge: 'indexers',
      at: Date.parse(indexer.healthCheckedAt),
      failure: indexer.healthStatus === 'offline',
      label: t(indexer.healthStatus === 'offline' ? 'overviewGraphCheckFailed' : 'overviewGraphCheckPassed', { name }),
    })
  }
  for (const scan of scans.data ?? []) {
    if (!scan.finishedAt) continue
    const name = enabledStorages.find((storage) => storage.id === scan.storageId)?.name ?? t('navAdminStorages')
    activity.push({
      id: scan.id,
      edge: 'storage',
      at: Date.parse(scan.finishedAt),
      failure: scan.status === 'failed',
      label: t(
        scan.status === 'cancelled'
          ? 'overviewGraphScanCancelled'
          : scan.status === 'failed'
            ? 'overviewGraphScanFailed'
            : 'overviewGraphScanFinished',
        { name },
      ),
    })
  }
  for (const task of completed.data?.items ?? []) {
    if (!task.completedAt) continue
    activity.push({
      id: task.id,
      edge: 'downloads',
      at: Date.parse(task.completedAt),
      failure: false,
      label: t('overviewGraphDownloadFinished', { name: task.work?.title || task.name }),
    })
  }

  return (
    <>
      <AdminBar title={t('navAdminOverview')} />
      <AdminMain className="max-w-none pb-6">
        {version.data?.updateAvailable && version.data.latest ? (
          <div className="mb-4 flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-line bg-ground-raise px-5 py-3.5">
            <div>
              <p className="font-semibold text-[14px] text-ink">
                {t('siteUpdateTitle', { current: `v${version.data.current}`, latest: version.data.latest.tagName })}
              </p>
              <p className="text-[12.5px] text-ink-3">{t('siteUpdateSyncForkGuide')}</p>
            </div>
            <Link to="/admin/site" className={adminButtonClass}>
              {t('siteUpdateViewDetails')}
            </Link>
          </div>
        ) : null}
        <OverviewDiagram
          nodes={nodes}
          activity={activity}
          brand={<BrandMark className="size-12 sm:size-14" />}
          uploadBps={enabledStorages.length && enabledNodes.length ? uploadBps : 0}
          members={members.slice(0, 3).map((member) => (
            <Link
              className="overview-member"
              key={member.id}
              to={`/admin/users?member=${encodeURIComponent(member.id)}`}
            >
              <span className="overview-avatar" aria-hidden="true">
                {Array.from(member.name)[0]?.toUpperCase()}
              </span>
              <span className="min-w-0">
                <b className="block truncate">{member.name}</b>
                {member.lastActiveAt ? (
                  <span className="block truncate text-ink-3 text-xs">
                    {t('overviewGraphLastActive', { when: fromNow(member.lastActiveAt, i18n.language) })}
                  </span>
                ) : null}
              </span>
            </Link>
          ))}
        />
      </AdminMain>
    </>
  )
}
