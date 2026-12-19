import { ResourceUnavailableError } from '@server/kernel/errors'
import type { CookieCloudConfig, CookieCloudDriveSession } from '@shared/settings'
import {
  COOKIE_CLOUD_DRIVE_KINDS,
  type CookieCloudDriveKind,
  type CookieCloudInput,
  type CookieCloudSummary,
} from '@shared/types/storage'
import { CookieCloudError, type StorageDeps } from '../ports'

const REFRESH_COOLDOWN_MS = 10_000
const uuidPattern = /^[A-Za-z0-9._-]{1,128}$/u
const lastRefresh = new Map<string, number>()

function normalizeConfig(input: CookieCloudConfig): CookieCloudConfig {
  const endpoint = input.endpoint.trim().replace(/\/+$/u, '')
  const url = URL.parse(endpoint)
  if (!url || (url.protocol !== 'http:' && url.protocol !== 'https:') || url.username || url.password) {
    throw new CookieCloudError('config', 'CookieCloud server URL must be a valid http(s) URL without credentials.')
  }
  const uuid = input.uuid.trim()
  const password = input.password.trim()
  if (!uuidPattern.test(uuid)) {
    throw new CookieCloudError('config', 'CookieCloud UUID contains invalid characters.')
  }
  if (!password) {
    throw new CookieCloudError('config', 'CookieCloud password is required.')
  }
  return { endpoint, uuid, password }
}

export function cookieCloudSessionCredential(
  kind: CookieCloudDriveKind,
  session: CookieCloudDriveSession | undefined,
): string | null {
  if (!session) return null
  if (kind === '123pan' || kind === 'mobile' || kind === 'aliyundrive') return session.token ?? null
  return session.cookie ?? null
}

function toSummary(
  config: CookieCloudConfig | null,
  sessions: { syncedAt: number; drives: Partial<Record<CookieCloudDriveKind, CookieCloudDriveSession>> } | null,
): CookieCloudSummary {
  if (!config) {
    return { configured: false, endpoint: null, uuid: null, syncedAt: null, drives: [] }
  }
  const drives = COOKIE_CLOUD_DRIVE_KINDS.filter((kind) => Boolean(sessions?.drives[kind]))
  return {
    configured: true,
    endpoint: config.endpoint,
    uuid: config.uuid,
    syncedAt: sessions?.syncedAt ?? null,
    drives,
  }
}

export async function getCookieCloudSummary(deps: Pick<StorageDeps, 'siteSettings'>): Promise<CookieCloudSummary> {
  if (!deps.siteSettings) return toSummary(null, null)
  const settings = await deps.siteSettings.getMany(['cookie_cloud_config', 'cookie_cloud_sessions'])
  return toSummary(settings.cookie_cloud_config ?? null, settings.cookie_cloud_sessions ?? null)
}

export async function syncCookieCloud(
  deps: Pick<StorageDeps, 'siteSettings' | 'cookieCloud'>,
  input: CookieCloudInput,
  now = Date.now(),
): Promise<CookieCloudSummary> {
  if (!deps.siteSettings) throw new ResourceUnavailableError('Site settings are not configured.')
  if (!deps.cookieCloud) throw new ResourceUnavailableError('CookieCloud client is not configured.')
  const existing = await deps.siteSettings.get('cookie_cloud_config')
  const endpoint = input.endpoint?.trim() || existing?.endpoint || ''
  const uuid = input.uuid?.trim() || existing?.uuid || ''
  const password = input.password?.trim() || existing?.password || ''
  if (!endpoint || !uuid || !password) {
    throw new CookieCloudError('config', 'CookieCloud server URL, UUID, and password are required.')
  }
  const config = normalizeConfig({ endpoint, uuid, password })
  const sessions = await deps.cookieCloud.fetchSessions(config, now)
  await deps.siteSettings.set('cookie_cloud_config', config, now)
  await deps.siteSettings.set('cookie_cloud_sessions', sessions, now)
  return toSummary(config, sessions)
}

export async function deleteCookieCloud(deps: Pick<StorageDeps, 'siteSettings'>, now = Date.now()): Promise<void> {
  if (!deps.siteSettings) throw new ResourceUnavailableError('Site settings are not configured.')
  await deps.siteSettings.delete(['cookie_cloud_config', 'cookie_cloud_sessions'], now)
}

export async function resolveCookieCloudCredential(
  deps: Pick<StorageDeps, 'siteSettings' | 'cookieCloud'>,
  kind: CookieCloudDriveKind,
  options: { refresh?: boolean; now?: number } = {},
): Promise<string | null> {
  if (!deps.siteSettings) return null
  const now = options.now ?? Date.now()
  const settings = await deps.siteSettings.getMany(['cookie_cloud_config', 'cookie_cloud_sessions'])
  const existing = cookieCloudSessionCredential(kind, settings.cookie_cloud_sessions?.drives[kind])
  if (existing && !options.refresh) return existing
  const config = settings.cookie_cloud_config
  if (!config || !deps.cookieCloud) return existing
  const refreshKey = `${config.endpoint}|${config.uuid}`
  const previousAttempt = lastRefresh.get(refreshKey) ?? 0
  if (now - previousAttempt < REFRESH_COOLDOWN_MS) return existing
  lastRefresh.set(refreshKey, now)
  try {
    const fresh = await deps.cookieCloud.fetchSessions(config, now)
    await deps.siteSettings.set('cookie_cloud_sessions', fresh, now)
    return cookieCloudSessionCredential(kind, fresh.drives[kind])
  } catch {
    return existing
  }
}

export function resetCookieCloudRefreshCooldownForTest(): void {
  lastRefresh.clear()
}
