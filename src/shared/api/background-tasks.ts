import { backgroundTaskCollectionSchema, backgroundTaskRunSchema } from '@shared/background-tasks'
import { apiRequest } from './client'

export async function listBackgroundTasks() {
  return backgroundTaskCollectionSchema.parse(
    await apiRequest('/api/background-tasks', 'Could not load background tasks'),
  )
}

export async function createBackgroundTaskRun(taskId: string) {
  const run = await apiRequest(
    `/api/background-tasks/${encodeURIComponent(taskId)}/runs`,
    'Could not queue the background task',
    { method: 'POST' },
  )
  return backgroundTaskRunSchema.parse(run)
}
