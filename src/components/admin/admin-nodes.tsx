import type { AdminDownloadTask, DownloaderSummary } from '@shared/types/acquisition'
import { HOSTED_DOWNLOADER_KIND } from '@shared/types/acquisition'
import { useTranslation } from 'react-i18next'
import { formatSize, formatSpeed } from '@/components/admin/admin-ui'

type Translate = (key: string, options?: Record<string, unknown>) => string

const OS_NAMES: Record<string, string> = { linux: 'Linux', darwin: 'macOS', windows: 'Windows', freebsd: 'FreeBSD' }

export function nodeSubtitle(node: DownloaderSummary, t: Translate): string | null {
  if (node.kind === HOSTED_DOWNLOADER_KIND) return t('overviewHostedSubtitle')
  const parts: string[] = []
  const [os, arch] = (node.node?.platform ?? '').split('/')
  if (os) parts.push(OS_NAMES[os] ?? os)
  if (arch) parts.push(arch)
  const version = nodeVersion(node)
  if (version) {
    const commit = nodeCommit(node)
    parts.push(commit ? `v${version} · ${commit}` : `v${version}`)
  }
  return parts.length > 0 ? parts.join(' · ') : null
}

export function nodeVersion(node: DownloaderSummary): string | null {
  return node.node?.agentVersion ? node.node.agentVersion.replace(/^v/u, '') : null
}

function nodeCommit(node: DownloaderSummary): string | null {
  const commit = node.node?.agentCommit?.trim()
  return commit ? commit : null
}

export function nodeName(node: DownloaderSummary, t: Translate): string {
  if (node.kind === HOSTED_DOWNLOADER_KIND) return t('overviewHostedDownload')
  return node.description ?? node.node?.nodeName ?? t('overviewUnnamedNode')
}

export function taskTitle(task: AdminDownloadTask): string {
  return [taskName(task), task.request?.grade, task.totalBytes ? formatSize(task.totalBytes) : null]
    .filter(Boolean)
    .join(' · ')
}

export function taskName(task: AdminDownloadTask): string {
  if (!task.work) return task.name
  const season = task.work.seasonNumber
  return season === null ? task.work.title : `${task.work.title} S${String(season).padStart(2, '0')}`
}

export function minutesLeft(task: { totalBytes: number | null; downloadedBytes: number; downloadBps: number }) {
  if (task.totalBytes === null || task.downloadBps <= 0) return null
  const remaining = Math.max(0, task.totalBytes - task.downloadedBytes)
  return Math.max(1, Math.ceil(remaining / task.downloadBps / 60))
}

export function progressPercent(task: { totalBytes: number | null; downloadedBytes: number }): number | null {
  return task.totalBytes ? Math.min(100, (task.downloadedBytes / task.totalBytes) * 100) : null
}

export function RunningDownloadRow({
  task,
  name,
  poster,
}: {
  task: { totalBytes: number | null; downloadedBytes: number; downloadBps: number }
  name: string
  poster: string | null
}) {
  const { t } = useTranslation()
  const progress = progressPercent(task)
  const minutes = minutesLeft(task)
  return (
    <li className="grid grid-cols-[32px_minmax(0,1fr)_76px] items-center gap-3 border-line border-t py-2.5">
      {poster ? (
        <img src={poster} alt="" className="h-12 w-8 rounded object-cover" />
      ) : (
        <span className="h-12 w-8 rounded bg-glass" aria-hidden="true" />
      )}
      <div className="min-w-0">
        <b className="block truncate font-semibold text-[13px] text-ink">{name}</b>
        <div
          role="progressbar"
          aria-label={name}
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuenow={progress === null ? undefined : Math.round(progress)}
          className="mt-1.5 h-[3px] rounded-sm bg-ink/12"
        >
          <i className="block h-full rounded-sm bg-in-flight" style={{ width: `${progress ?? 0}%` }} />
        </div>
      </div>
      <span className="text-right text-[12px] text-ink-2 tabular-nums leading-snug">
        {formatSpeed(task.downloadBps)}
        {minutes !== null ? (
          <>
            <br />
            {t('overviewEta', { count: minutes })}
          </>
        ) : null}
      </span>
    </li>
  )
}
