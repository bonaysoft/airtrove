import { SUBTITLE_SOURCE_IDS } from '@shared/types/metadata'
import { NOTIFICATION_EVENTS, NOTIFICATION_REQUESTER_TARGET } from '@shared/types/notifications'
import { expect, it } from 'vitest'
import { apiFetch, createAuthedUser } from './storage-node'

it('refuses the top-level addresses of resources with their own life to a member [spec: auth/admin-only]', async () => {
  const member = await createAuthedUser('top-level-addresses', 'user')
  const channelId = crypto.randomUUID()
  const testId = crypto.randomUUID()
  const attempts: Array<[string, string]> = [
    ['GET', '/api/metadata-addons'],
    ['PATCH', '/api/metadata-addons/omdb'],
    ['GET', '/api/metadata-samples/tmdb'],
    ['GET', '/api/metadata-preferences'],
    ['PATCH', '/api/metadata-preferences'],
    ['POST', '/api/metadata-refreshes'],
    ['GET', '/api/subtitle-preferences'],
    ['PATCH', '/api/subtitle-preferences'],
    ['GET', '/api/subtitle-sources'],
    ['PATCH', `/api/subtitle-sources/${SUBTITLE_SOURCE_IDS[0]}`],
    ['GET', '/api/subtitle-coverage'],
    ['GET', '/api/missing-subtitles'],
    ['POST', '/api/subtitle-searches'],
    ['GET', '/api/notification-channels'],
    ['POST', '/api/notification-channels'],
    ['GET', `/api/notification-channels/${channelId}`],
    ['PATCH', `/api/notification-channels/${channelId}`],
    ['DELETE', `/api/notification-channels/${channelId}`],
    ['POST', `/api/notification-channels/${channelId}/tests`],
    ['GET', `/api/notification-channels/${channelId}/tests/${testId}`],
    ['GET', `/api/notification-channels/${channelId}/webhook-secret`],
    ['GET', '/api/notification-routes'],
    ['PUT', `/api/notification-routes/${NOTIFICATION_EVENTS[0]}/${NOTIFICATION_REQUESTER_TARGET}`],
    ['GET', '/api/indexer-addon-manifest?url=https://addon.test'],
    ['GET', '/api/storage-routing'],
    ['PUT', '/api/storage-routing'],
    ['GET', '/api/cookie-cloud'],
    ['PUT', '/api/cookie-cloud'],
    ['DELETE', '/api/cookie-cloud'],
    ['POST', '/api/storage-tests'],
    ['POST', '/api/storage-folder-listings'],
    ['POST', '/api/drive-authorizations'],
    ['POST', '/api/drive-authorization-checks'],
    ['GET', '/api/zpan-authorization?endpoint=https://z.test'],
    ['POST', '/api/google-drive-authorizations'],
    ['POST', '/api/onedrive-authorizations'],
    ['POST', '/api/aliyundrive-authorizations'],
    ['POST', '/api/aliyundrive-scans'],
    ['POST', '/api/aliyundrive-scan-checks'],
  ]
  for (const [method, path] of attempts) {
    const response = await apiFetch(path, { method, cookie: member.cookie })
    expect({ method, path, status: response.status }).toEqual({ method, path, status: 403 })
  }
})
