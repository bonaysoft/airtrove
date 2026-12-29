import type { AdminDownloadTask, DownloaderSummary } from '@shared/types/acquisition'
import { HOSTED_DOWNLOADER_KIND } from '@shared/types/acquisition'
import { formatSize } from '@/shared/lib/format-size'
import { TransferProgress } from '@/shared/ui/transfer-progress'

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

function taskTitle(task: AdminDownloadTask): string {
  return [taskName(task), task.request?.grade, task.totalBytes ? formatSize(task.totalBytes) : null]
    .filter(Boolean)
    .join(' · ')
}

export function taskName(task: AdminDownloadTask): string {
  if (!task.work) return task.name
  const season = task.work.seasonNumber
  return season === null ? task.work.title : `${task.work.title} S${String(season).padStart(2, '0')}`
}

export function storageUploadSpeed(tasks: readonly AdminDownloadTask[]): number {
  return tasks.reduce(
    (sum, task) => sum + (task.status === 'running' && task.stage === 'uploading' ? task.storageUploadBps : 0),
    0,
  )
}

export function RunningDownloadRow({ task }: { task: AdminDownloadTask }) {
  const poster = task.work?.imageUrl
  return (
    <li className="grid grid-cols-[36px_minmax(0,1fr)] gap-3 border-line border-t py-3">
      {poster ? (
        <img src={poster} alt="" className="h-[54px] w-9 rounded-[5px] object-cover" />
      ) : (
        <span className="h-[54px] w-9 rounded-[5px] bg-glass" aria-hidden="true" />
      )}
      <div className="min-w-0">
        <b className="mb-1.5 block truncate font-semibold text-[13px] text-ink">{taskTitle(task)}</b>
        <TransferProgress task={task} name={taskName(task)} />
      </div>
    </li>
  )
}
