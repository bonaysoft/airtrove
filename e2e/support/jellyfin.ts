import type { APIRequestContext } from '@playwright/test'

export function jellyfinClient(deviceId: string) {
  return `MediaBrowser Client="Infuse", Device="Playwright", DeviceId="${deviceId}", Version="8.0"`
}

export function jellyfinSignIn(api: APIRequestContext, client: string, username: string, password: string) {
  return api.post('/jellyfin/Users/AuthenticateByName', {
    headers: { 'X-Emby-Authorization': client },
    data: { Username: username, Pw: password },
  })
}
