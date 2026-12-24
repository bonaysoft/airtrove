import { BACKGROUND_TASK_AREAS, type BackgroundTask } from '@shared/background-tasks'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { LoaderCircle, Play } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import { AdminBar, AdminMain, AdminSection, adminButtonClass, DotLabel } from '@/features/admin/admin-ui'
import { createBackgroundTaskRun, listBackgroundTasks } from '@/shared/api/background-tasks'
import { ApiError } from '@/shared/api/client'

const queryKey = ['background-tasks'] as const

function isActive(task: BackgroundTask) {
  return task.run?.status === 'running' || task.run?.status === 'queued'
}

function isUnfinished(task: BackgroundTask) {
  return isActive(task) || task.run?.status === 'deferred'
}

export function BackgroundTasksPage() {
  const { t } = useTranslation()
  const tasks = useQuery({
    queryKey,
    queryFn: listBackgroundTasks,
    refetchInterval: (query) => (query.state.data?.items.some(isActive) ? 2_000 : 15_000),
  })

  return (
    <>
      <AdminBar title={t('navAdminBackgroundTasks')} />
      <AdminMain>
        {tasks.isPending && <LoaderCircle className="size-5 animate-spin text-ink-3" aria-label={t('loading')} />}
        {tasks.isError && (
          <div className="mb-3 flex items-center gap-3 text-sm text-ink-2" role="alert">
            {t('backgroundTasksLoadFailed')}
            <button type="button" className={adminButtonClass} onClick={() => void tasks.refetch()}>
              {t('retry')}
            </button>
          </div>
        )}
        {tasks.data &&
          BACKGROUND_TASK_AREAS.map((area) => {
            const items = tasks.data.items.filter((task) => task.area === area)
            if (items.length === 0) return null
            return (
              <AdminSection key={area} title={t(`backgroundTaskAreas.${area}`)}>
                <ul className="divide-y divide-line overflow-hidden rounded-2xl border border-line bg-ground-raise">
                  {items.map((task) => (
                    <TaskRow key={task.id} task={task} />
                  ))}
                </ul>
              </AdminSection>
            )
          })}
      </AdminMain>
    </>
  )
}

function TaskRow({ task }: { task: BackgroundTask }) {
  const { t, i18n } = useTranslation()
  const client = useQueryClient()
  const submit = useMutation({
    mutationFn: () => createBackgroundTaskRun(task.id),
    onSettled: () => client.invalidateQueries({ queryKey }),
  })
  const { run } = task
  const name = t(`backgroundTaskCopy.${task.id}.name`, { defaultValue: t('backgroundTaskUnnamed') })
  const description = t(`backgroundTaskCopy.${task.id}.description`, { defaultValue: '' })
  const status = run?.status ?? 'never'
  const tone = status === 'succeeded' ? 'ok' : status === 'never' ? 'off' : 'warn'
  const timestamp = run?.startedAt ?? run?.queuedAt
  const duration = run?.startedAt != null && run.finishedAt != null ? (run.finishedAt - run.startedAt) / 1000 : null
  const date = new Intl.DateTimeFormat(i18n.language, { dateStyle: 'medium', timeStyle: 'short' })
  const seconds = new Intl.NumberFormat(i18n.language, { style: 'unit', unit: 'second', maximumFractionDigits: 1 })
  const submitMessage =
    submit.error instanceof ApiError && submit.error.problemType === 'background-task-busy'
      ? t('backgroundTaskAlreadyActive')
      : t('backgroundTaskSubmitFailed')

  return (
    <li className="grid grid-cols-[minmax(0,1fr)_auto] gap-x-3 gap-y-2 px-4 py-3.5 lg:grid-cols-[minmax(11rem,1fr)_minmax(9rem,0.65fr)_minmax(9rem,0.65fr)_auto] lg:items-start lg:gap-4 lg:px-5">
      <div className="min-w-0">
        <h3 className="font-semibold text-ink text-sm">{name}</h3>
        {description && <p className="mt-1 text-ink-2 text-xs leading-relaxed">{description}</p>}
      </div>
      <div className="col-start-1 text-ink-2 text-xs lg:col-start-2">
        <p className="mb-1 font-medium text-ink-3">{t('backgroundTaskSchedule')}</p>
        {task.schedules.map(({ intervalMinutes, nextAt }) => (
          <p key={intervalMinutes}>
            {t(`backgroundTaskInterval_${intervalMinutes}`)} {' · '}
            <time dateTime={new Date(nextAt).toISOString()}>{date.format(nextAt)}</time>
          </p>
        ))}
      </div>
      <div className="col-span-2 text-xs lg:col-span-1 lg:col-start-3">
        <DotLabel tone={tone}>{t(`backgroundTaskStatus_${status}`)}</DotLabel>
        {run && timestamp != null && (
          <p className="mt-1 text-ink-2">
            <time dateTime={new Date(timestamp).toISOString()}>{date.format(timestamp)}</time>
            {' · '}
            {t(`backgroundTaskTrigger_${run.trigger}`)}
            {duration == null ? null : ` · ${seconds.format(Math.max(0, duration))}`}
          </p>
        )}
        {run?.failure && <p className="mt-1 text-ink-2">{t(`backgroundTaskFailure_${run.failure}`)}</p>}
        {task.runs.length > 1 && (
          <details className="mt-2 text-ink-2">
            <summary className="cursor-pointer font-medium text-ink-3">{t('backgroundTaskRecentRuns')}</summary>
            <ul className="mt-1 space-y-0.5" aria-label={t('backgroundTaskRecentRuns')}>
              {task.runs.map((item) => {
                const at = item.startedAt ?? item.queuedAt
                return (
                  <li key={item.id}>
                    <time dateTime={new Date(at).toISOString()}>{date.format(at)}</time>
                    {' · '}
                    {t(`backgroundTaskTrigger_${item.trigger}`)}
                    {' · '}
                    {t(`backgroundTaskStatus_${item.status}`)}
                  </li>
                )
              })}
            </ul>
          </details>
        )}
        {submit.isError && (
          <p className="mt-1 text-ink-2" role="alert">
            {submitMessage}
          </p>
        )}
      </div>
      {task.canRunManually ? (
        <button
          type="button"
          className={`${adminButtonClass} col-start-2 row-start-1 justify-self-end lg:col-start-4`}
          aria-label={t('backgroundTaskRunNamed', { name })}
          disabled={submit.isPending || isUnfinished(task)}
          onClick={() => submit.mutate()}
        >
          {submit.isPending ? <LoaderCircle className="animate-spin" /> : <Play />}
          {t('backgroundTaskRunNow')}
        </button>
      ) : (
        <span className="col-start-2 row-start-1 justify-self-end whitespace-nowrap py-2 text-ink-3 text-xs lg:col-start-4">
          {t('backgroundTaskAutomaticOnly')}
        </span>
      )}
    </li>
  )
}
