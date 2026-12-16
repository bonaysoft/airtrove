import type { Env } from '@server/env'
import { generateUuidV7 } from '@server/kernel/domain/uuidv7'
import { ResourceConflictError, ResourceNotFoundError } from '@server/kernel/errors'
import { ConnectorCredentialsUnreadableError, decryptConnectorPayload } from '@server/modules/platform'
import type {
  MusicSourceHealthCheck,
  MusicSourcePlatformSummary,
  MusicSourceProxy,
  MusicSourceStatus,
  MusicSourceSummary,
} from '@shared/types/acquisition'
import { describeMusicProxy, type MusicProxy, parseMusicProxy } from '../domain/music-proxy'
import type {
  ConnectedMusicAccount,
  MusicPlatform,
  MusicPlatformSession,
  MusicSourceRecord,
  MusicTrackAvailabilityResult,
} from '../ports'
import type { Deps } from './deps'
import { musicPlatformCanDownload } from './music-platforms'

export const MUSIC_AVAILABILITY_TTL_MS = 6 * 60 * 60 * 1000
const MUSIC_AVAILABILITY_CHECK_PAGE_SIZE = 500
const SIGN_IN_LOST = 'The sign-in no longer works. Sign in to the account again.'
const MEMBERSHIP_EXPIRED = 'The music source membership has expired. Renew it to fetch member tracks.'
const SONGS_REFUSED = 'The music service refused the last song request. '
const ACCOUNT_REFUSALS: Record<string, string> = {
  membership:
    'The account has no membership, so the service refuses its paid songs at every quality. Other sources fetch them.',
  region:
    'The service refuses to play songs to the account from this server, even free ones, so this source fetches none. A proxy in mainland China lets it through.',
}

export interface OpenMusicSource {
  source: MusicSourceRecord
  platform: MusicPlatform
  session: MusicPlatformSession
}

export function listMusicSourcePlatforms(deps: Deps): MusicSourcePlatformSummary[] {
  return [...deps.musicPlatforms.values()]
    .filter((platform) => platform.accountAuth && musicPlatformCanDownload(platform))
    .map((platform) => ({ platform: platform.id, authModes: [...(platform.accountAuth?.modes ?? [])] }))
}

export async function moveSongAvailability(
  deps: Pick<Deps, 'songAvailabilityRepo'>,
  merged: { fromItemId: string; toItemId: string },
): Promise<void> {
  await deps.songAvailabilityRepo.moveItem(merged.fromItemId, merged.toItemId, Date.now())
}

export async function listMusicSources(deps: Deps): Promise<MusicSourceSummary[]> {
  return (await deps.musicSourcesRepo.list()).map(toMusicSourceSummary)
}

export async function getMusicSource(deps: Deps, id: string): Promise<MusicSourceSummary> {
  return toMusicSourceSummary(await requireSource(deps, id))
}

export async function updateMusicSource(
  deps: Deps,
  id: string,
  patch: { enabled?: boolean; priority?: number },
): Promise<MusicSourceSummary> {
  const updated = await deps.musicSourcesRepo.update(id, patch, Date.now())
  if (!updated) throw new ResourceNotFoundError('Music source not found.')
  return toMusicSourceSummary(updated)
}

export async function deleteMusicSource(deps: Deps, id: string): Promise<void> {
  const source = await requireSource(deps, id)
  if (!(await deps.musicSourcesRepo.delete(id, Date.now()))) throw new ResourceNotFoundError('Music source not found.')
  await deps.songAvailabilityRepo.clear(id)
  await saveProxy(deps, source.platform, null)
}

export async function getMusicSourceProxy(deps: Deps, id: string): Promise<MusicSourceProxy> {
  const source = await requireSource(deps, id)
  const proxy = await readProxy(deps, source.platform)
  return toMusicSourceProxy(Boolean(deps.musicPlatforms.get(source.platform)?.acceptsProxy), proxy)
}

export async function setMusicSourceProxy(deps: Deps, id: string, url: string | null): Promise<MusicSourceProxy> {
  const source = await requireSource(deps, id)
  if (!deps.musicPlatforms.get(source.platform)?.acceptsProxy) {
    throw new ResourceConflictError('This music service does not support a proxy.')
  }
  const proxy = url === null ? null : parseMusicProxy(url)
  if (url !== null && !proxy) throw new ResourceConflictError('The proxy must be an http:// or socks5:// address.')
  await saveProxy(deps, source.platform, url === null ? null : url.trim())
  await deps.songAvailabilityRepo.clear(source.id)
  if (isAccountRefusal(source.healthMessage)) {
    const now = Date.now()
    await deps.musicSourcesRepo.update(source.id, { healthMessage: null, healthCheckedAt: now }, now)
  }
  return toMusicSourceProxy(true, proxy)
}

async function readProxy(deps: Deps, platform: string): Promise<MusicProxy | null> {
  const value = (await deps.siteSettings.get('music_source_proxies'))?.[platform]
  return value ? parseMusicProxy(value) : null
}

async function saveProxy(deps: Deps, platform: string, url: string | null): Promise<void> {
  const proxies = (await deps.siteSettings.get('music_source_proxies')) ?? {}
  if (url === null && !(platform in proxies)) return
  const { [platform]: _replaced, ...others } = proxies
  const next = url === null ? others : { ...others, [platform]: url }
  const now = Date.now()
  if (Object.keys(next).length === 0) await deps.siteSettings.delete(['music_source_proxies'], now)
  else await deps.siteSettings.set('music_source_proxies', next, now)
}

function toMusicSourceProxy(supported: boolean, proxy: MusicProxy | null): MusicSourceProxy {
  return {
    supported,
    url: proxy ? describeMusicProxy(proxy) : null,
    authenticated: Boolean(proxy && (proxy.username || proxy.password)),
  }
}

export async function checkMusicSourceHealth(deps: Deps, env: Env, id: string): Promise<MusicSourceHealthCheck> {
  const source = await requireSource(deps, id)
  const now = Date.now()
  let status: MusicSourceStatus = 'connected'
  let message: string | null = null
  let profile: Pick<MusicSourceRecord, 'displayName' | 'avatarUrl'> | undefined
  try {
    const opened = await openSource(deps, env, source)
    const account = await opened?.session.account()
    if (!opened || !account) {
      status = 'reauth_required'
      message = SIGN_IN_LOST
    } else {
      if (account.externalAccountId === source.externalAccountId) {
        profile = { displayName: account.displayName, avatarUrl: account.avatarUrl ?? source.avatarUrl }
      }
      if (await opened.session.membershipExpired?.()) {
        status = 'error'
        message = MEMBERSHIP_EXPIRED
      } else if (source.healthMessage?.startsWith(SONGS_REFUSED)) {
        status = 'error'
        message = source.healthMessage
      } else if (isAccountRefusal(source.healthMessage)) {
        message = source.healthMessage
      }
    }
  } catch (error) {
    status = 'error'
    message = error instanceof Error ? error.message : 'The music service could not be reached.'
  }
  await deps.musicSourcesRepo.update(
    id,
    { ...profile, status, healthMessage: message, healthCheckedAt: now },
    now,
    source.credentialsEncrypted,
  )
  return { status, message, checkedAt: new Date(now).toISOString() }
}

export async function saveSignedInMusicSource(
  deps: Deps,
  platform: MusicPlatform,
  account: ConnectedMusicAccount,
  credentialsEncrypted: string,
): Promise<MusicSourceSummary> {
  const saved = await deps.musicSourcesRepo.save({
    id: generateUuidV7(),
    platform: platform.id,
    externalAccountId: account.externalAccountId,
    displayName: account.displayName,
    avatarUrl: account.avatarUrl,
    credentialsEncrypted,
    now: Date.now(),
  })
  return toMusicSourceSummary(saved)
}

export async function openMusicSources(deps: Deps, env: Env, excludedPlatform?: string): Promise<OpenMusicSource[]> {
  const opened: OpenMusicSource[] = []
  for (const source of await deps.musicSourcesRepo.list()) {
    if (source.platform === excludedPlatform || !usable(deps, source)) continue
    const open = await openSource(deps, env, source)
    if (open) opened.push(open)
  }
  return opened
}

export async function openPlatformMusicSource(deps: Deps, env: Env, platform: string): Promise<OpenMusicSource | null> {
  const source = await deps.musicSourcesRepo.findByPlatform(platform)
  if (!source || !usable(deps, source)) return null
  return openSource(deps, env, source)
}

export async function openPublicMusicSession(
  deps: Deps,
  env: Env,
  platform: MusicPlatform,
): Promise<MusicPlatformSession> {
  return (await openPlatformMusicSource(deps, env, platform.id))?.session ?? platform.open(null)
}

export async function recordMusicSourceAnswer(
  deps: Deps,
  source: MusicSourceRecord,
  availability: Pick<MusicTrackAvailabilityResult, 'status' | 'reason' | 'providerDetails'>,
  message: string | null = null,
): Promise<void> {
  if (availability.reason === 'authentication_required') return markSignInLost(deps, source)
  const health = healthAfterAnswer(source, availability, message)
  if (!health || (Object.keys(health) as (keyof typeof health)[]).every((key) => health[key] === source[key])) return
  const now = Date.now()
  await deps.musicSourcesRepo.update(source.id, { ...health, healthCheckedAt: now }, now)
  Object.assign(source, health)
}

function healthAfterAnswer(
  source: MusicSourceRecord,
  availability: Pick<MusicTrackAvailabilityResult, 'status' | 'reason' | 'providerDetails'>,
  message: string | null,
): Partial<Pick<MusicSourceRecord, 'status' | 'healthMessage'>> | null {
  if (availability.providerDetails.membershipExpired === true) {
    return { status: 'error', healthMessage: MEMBERSHIP_EXPIRED }
  }
  if (availability.reason === 'risk_control') {
    return { status: 'error', healthMessage: `${SONGS_REFUSED}${message ?? ''}`.trim() }
  }
  const kind = availability.providerDetails.accountRefusal
  const refusal = typeof kind === 'string' ? ACCOUNT_REFUSALS[kind] : undefined
  if (refusal) {
    const kept =
      source.healthMessage === ACCOUNT_REFUSALS.region ||
      (kind === 'membership' && source.healthMessage === MEMBERSHIP_EXPIRED)
    return kept ? null : { healthMessage: refusal }
  }
  if (availability.status === 'available' && source.healthMessage?.startsWith(SONGS_REFUSED)) {
    return { status: 'connected', healthMessage: null }
  }
  return null
}

function widestRefusalFirst(answers: Iterable<MusicTrackAvailabilityResult>): MusicTrackAvailabilityResult[] {
  const region = (answer: MusicTrackAvailabilityResult) => Number(answer.providerDetails.accountRefusal === 'region')
  return [...answers].sort((a, b) => region(b) - region(a))
}

function isAccountRefusal(message: string | null): message is string {
  return message !== null && Object.values(ACCOUNT_REFUSALS).includes(message)
}

export async function refreshMusicSourceAvailability(deps: Deps, env: Env, platform: string): Promise<void> {
  const open = await openPlatformMusicSource(deps, env, platform)
  if (!open) return
  const { source, session } = open
  const staleBefore = Date.now() - MUSIC_AVAILABILITY_TTL_MS
  let checkedTracks = 0
  let after: string | null = null
  while (true) {
    const listed = await deps.listedSongsRepo.listListed(source.platform, after, MUSIC_AVAILABILITY_CHECK_PAGE_SIZE)
    if (listed.length === 0) return
    after = listed.at(-1)?.id ?? null
    const answers = await deps.songAvailabilityRepo.forItems(
      source.id,
      listed.map((song) => song.id),
    )
    const candidates = listed.flatMap((song) => {
      const checkedAt = answers.get(song.id)?.checkedAt ?? null
      return song.source && (checkedAt === null || checkedAt <= staleBefore)
        ? [{ id: song.id, trackId: song.source.externalId }]
        : []
    })
    if (candidates.length === 0) continue
    const result = await session.checkTrackAvailability(candidates.map((track) => track.trackId))
    const checkedAt = Date.now()
    await deps.songAvailabilityRepo.save(
      source.id,
      candidates.map((track) => {
        const availability = result.results.get(track.trackId) ?? {
          status: 'unknown' as const,
          reason: result.interrupted?.reason ?? 'malformed_response',
          providerCode: result.interrupted?.providerCode ?? null,
          providerDetails: {},
        }
        return { itemId: track.id, ...availability, checkedAt }
      }),
    )
    checkedTracks += result.results.size
    for (const answer of widestRefusalFirst(result.results.values()))
      await recordMusicSourceAnswer(deps, source, answer)
    if (result.interrupted) {
      const { reason, message } = result.interrupted
      await recordMusicSourceAnswer(deps, source, { status: 'unknown', reason, providerDetails: {} }, message)
      console.warn(
        JSON.stringify({
          event: 'music_source.availability.interrupted',
          musicSourceId: source.id,
          checkedTracks,
          pendingTracks: candidates.length - result.results.size,
          reason: result.interrupted.reason,
          providerCode: result.interrupted.providerCode,
          message: result.interrupted.message,
        }),
      )
      return
    }
  }
}

export function toMusicSourceSummary(record: MusicSourceRecord): MusicSourceSummary {
  return {
    id: record.id,
    platform: record.platform,
    externalAccountId: record.externalAccountId,
    displayName: record.displayName,
    avatarUrl: record.avatarUrl,
    status: record.status,
    enabled: record.enabled,
    priority: record.priority,
    healthMessage: record.healthMessage,
    healthCheckedAt: record.healthCheckedAt === null ? null : new Date(record.healthCheckedAt).toISOString(),
    createdAt: new Date(record.createdAt).toISOString(),
    updatedAt: new Date(record.updatedAt).toISOString(),
  }
}

function usable(deps: Deps, source: MusicSourceRecord): boolean {
  return (
    source.enabled &&
    source.status !== 'reauth_required' &&
    musicPlatformCanDownload(deps.musicPlatforms.get(source.platform))
  )
}

async function openSource(deps: Deps, env: Env, source: MusicSourceRecord): Promise<OpenMusicSource | null> {
  const platform = deps.musicPlatforms.get(source.platform)
  if (!platform) return null
  let credentials: unknown
  try {
    credentials = await decryptConnectorPayload(env.connectorCredentialsSecret, source.credentialsEncrypted)
  } catch (error) {
    if (!(error instanceof ConnectorCredentialsUnreadableError)) throw error
    await markSignInLost(deps, source)
    return null
  }
  const proxy = platform.acceptsProxy ? await readProxy(deps, platform.id) : null
  return { source, platform, session: platform.open(credentials, { proxy }) }
}

async function markSignInLost(deps: Deps, source: MusicSourceRecord): Promise<void> {
  const now = Date.now()
  await deps.musicSourcesRepo.update(
    source.id,
    { status: 'reauth_required', healthMessage: SIGN_IN_LOST, healthCheckedAt: now },
    now,
  )
}

async function requireSource(deps: Deps, id: string): Promise<MusicSourceRecord> {
  const source = await deps.musicSourcesRepo.get(id)
  if (!source) throw new ResourceNotFoundError('Music source not found.')
  return source
}
