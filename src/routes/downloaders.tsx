import { DOWNLOAD_TASK_GROUPS, type DownloadTaskGroup } from '@shared/download-task-groups'
import { useCallback } from 'react'
import { useTranslation } from 'react-i18next'
import { useSearchParams } from 'react-router'
import { AdminBar, AdminMain } from '@/features/admin/admin-ui'
import { NodesTab } from '@/features/admin/download-nodes'
import { type TaskFilters, TasksTab } from '@/features/admin/download-tasks'

export function DownloadersPage() {
  const { t } = useTranslation()
  const [params, setParams] = useSearchParams()
  const tab = params.get('tab') === 'tasks' ? 'tasks' : 'nodes'

  const update = useCallback(
    (changes: Record<string, string | null>) => {
      setParams((current) => {
        const next = new URLSearchParams(current)
        for (const [key, value] of Object.entries(changes)) {
          if (value === null) next.delete(key)
          else next.set(key, value)
        }
        return next
      })
    },
    [setParams],
  )
  const onJoinChange = useCallback((join: string | null) => update({ join }), [update])

  const group = params.get('group')
  const filters: TaskFilters = {
    group: DOWNLOAD_TASK_GROUPS.includes(group as DownloadTaskGroup) ? (group as DownloadTaskGroup) : null,
    downloaderId: params.get('node'),
    requesterId: params.get('requester'),
    selected: params.get('task'),
  }

  return (
    <>
      <AdminBar
        title={t('navAdminDownloads')}
        tabs={[
          { label: t('downloadsTabNodes'), to: '?tab=nodes', current: tab === 'nodes' },
          { label: t('downloadsTabTasks'), to: '?tab=tasks', current: tab === 'tasks' },
        ]}
      />
      <AdminMain>
        {tab === 'nodes' ? (
          <NodesTab join={params.get('join')} onJoinChange={onJoinChange} />
        ) : (
          <TasksTab
            filters={filters}
            onChange={(next) =>
              update({
                ...('group' in next ? { group: next.group ?? null } : {}),
                ...('downloaderId' in next ? { node: next.downloaderId ?? null } : {}),
                ...('requesterId' in next ? { requester: next.requesterId ?? null } : {}),
                ...('selected' in next ? { task: next.selected ?? null } : {}),
              })
            }
          />
        )}
      </AdminMain>
    </>
  )
}
