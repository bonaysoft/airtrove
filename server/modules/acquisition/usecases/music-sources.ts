import type { Env } from '@server/env'
import { generateUuidV7 } from '@server/kernel/domain/uuidv7'
import { ResourceConflictError, ResourceNotFoundError } from '@server/kernel/errors'
import { decryptConnectorPayload, encryptConnectorPayload } from '@server/modules/platform'
import type { MusicSourceHealthCheck, MusicSourceStatus, MusicSourceSummary } from '@shared/types/acquisition'

import type { MusicPlatform, MusicPlatformSession, MusicSourceRecord, MusicTrackAvailabilityResult } from '../ports'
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

export async function moveSongAvailability(
  deps: Pick<Deps, 'songAvailabilityRepo'>,
  merged: { fromItemId: string; toItemId: string },
): Promise<void> {
  await deps.songAvailabilityRepo.moveItem(merged.fromItemId, merged.toItemId, Date.now())
}

export async function listMusicSources(deps: Deps): Promise<MusicSourceSummary[]> {
  return (await deps.musicSourcesRepo.list())
    .filter((source) => deps.musicPlatforms.has(source.platform))
    .map(toMusicSourceSummary)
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
  if (!(await deps.musicSourcesRepo.delete(id, Date.now()))) throw new ResourceNotFoundError('Music source not found.')
  await deps.songAvailabilityRepo.clear(id)
}

export async function getMusicIndex({ musicIndex }: Deps) {
  const { url, configured } = musicIndex
  if (!configured) return { url, status: 'unconfigured' as const, sources: [] }
  try {
    const sources = (await musicIndex.sources()).map(({ id, name, connected }) => ({ id, name, connected }))
    return { url, status: 'connected' as const, sources }
  } catch {
    return { url, status: 'error' as const, sources: [] }
  }
}

async function transfer(deps: Deps, env: Env, source: MusicSourceRecord, platform: MusicPlatform, origin: string) {
  if (!source.externalAccountId) return null
  const index = deps.musicIndex
  const remote = (await index.sources()).find((item) => item.id === source.platform)
  if (!remote) return 'This platform is missing from the music index.'
  let profile = remote.profile
  if (!remote.connected) {
    const proxy = (await deps.siteSettings.get('music_source_proxies'))?.[source.platform]
    const account = await decryptConnectorPayload(env.connectorCredentialsSecret, source.credentialsEncrypted)
    profile = await index.importAccount(source.platform, account, proxy)
  }
  if (!profile || profile.externalAccountId !== source.externalAccountId) return null
  const live = await platform.open({ externalAccountId: source.externalAccountId }).account()
  if (!live || live.externalAccountId !== source.externalAccountId) return null
  const now = Date.now()
  return deps.musicSourcesRepo.update(
    source.id,
    {
      indexOrigin: origin,
      status: 'connected',
      displayName: live.displayName,
      avatarUrl: live.avatarUrl ?? source.avatarUrl,
      healthCheckedAt: now,
      healthMessage: null,
    },
    now,
    source.credentialsEncrypted,
  )
}

export async function migrateMusicSources(deps: Deps, env: Env) {
  const { url, configured } = deps.musicIndex
  if (!configured || !url) return
  for (const source of await deps.musicSourcesRepo.list()) {
    const platform = deps.musicPlatforms.get(source.platform)
    if (source.indexOrigin || !platform || source.status === 'reauth_required') continue
    const saved = await transfer(deps, env, source, platform, url).catch(
      () => 'Music index transfer failed. Airtrove will retry.',
    )
    if (!saved || typeof saved === 'string') {
      const now = Date.now()
      await deps.musicSourcesRepo.update(
        source.id,
        {
          indexOrigin: null,
          status: 'error',
          healthCheckedAt: now,
          healthMessage: saved ?? 'Could not verify the original account at the music index. Check the account there.',
        },
        now,
        source.credentialsEncrypted,
      )
    }
  }
}

export async function connectMusicSource(deps: Deps, env: Env, id: string) {
  const index = deps.musicIndex
  const platform = deps.musicPlatforms.get(id)
  if (!index.configured || !index.url || !platform)
    throw new ResourceConflictError('Check the music index configuration.')
  const current = await deps.musicSourcesRepo.findByPlatform(id)
  if (current && !current.indexOrigin) {
    const saved = await transfer(deps, env, current, platform, index.url).catch(
      () => 'Music index transfer failed. Airtrove will retry.',
    )
    if (typeof saved === 'string') throw new ResourceConflictError(saved)
    if (!saved) throw new ResourceConflictError('Could not verify the original account at the music index.')
    return toMusicSourceSummary(saved)
  }
  const remote = (await index.sources()).find((item) => item.id === id && item.connected)?.profile
  if (!remote || (current && current.externalAccountId !== remote.externalAccountId)) {
    throw new ResourceConflictError('Check the connected account at the music index.')
  }
  const profile = await platform.open({ externalAccountId: remote.externalAccountId }).account()
  if (profile?.externalAccountId !== remote.externalAccountId)
    throw new ResourceConflictError('Check the music index account.')
  const saved = await deps.musicSourcesRepo.save({
    id: current?.id ?? generateUuidV7(),
    platform: id,
    externalAccountId: profile.externalAccountId,
    displayName: profile.displayName,
    avatarUrl: profile.avatarUrl,
    indexOrigin: index.url,
    credentialsEncrypted:
      current?.credentialsEncrypted ?? (await encryptConnectorPayload(env.connectorCredentialsSecret, null)),
    now: Date.now(),
  })
  await deps.songAvailabilityRepo.clear(saved.id)
  return toMusicSourceSummary(saved)
}

export async function checkMusicSourceHealth(deps: Deps, _env: Env, id: string): Promise<MusicSourceHealthCheck> {
  const source = await requireSource(deps, id)
  const now = Date.now()
  if (!source.indexOrigin)
    return {
      status: 'error',
      message: 'Account transfer to the music index is pending.',
      checkedAt: new Date(now).toISOString(),
    }
  let status: MusicSourceStatus = 'connected'
  let message: string | null = null
  let profile: Pick<MusicSourceRecord, 'displayName' | 'avatarUrl'> | undefined
  try {
    const opened = openSource(deps, source)
    const account = await opened?.session.account()
    if (!opened || !account || account.externalAccountId !== source.externalAccountId) {
      status = 'reauth_required'
      message = SIGN_IN_LOST
    } else {
      profile = { displayName: account.displayName, avatarUrl: account.avatarUrl ?? source.avatarUrl }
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

export async function openMusicSources(deps: Deps, _env: Env, excludedPlatform?: string): Promise<OpenMusicSource[]> {
  const opened: OpenMusicSource[] = []
  for (const source of await deps.musicSourcesRepo.list()) {
    if (source.platform === excludedPlatform || !usable(deps, source)) continue
    const open = openSource(deps, source)
    if (open) opened.push(open)
  }
  return opened
}

export async function openPlatformMusicSource(
  deps: Deps,
  _env: Env,
  platform: string,
): Promise<OpenMusicSource | null> {
  const source = await deps.musicSourcesRepo.findByPlatform(platform)
  if (!source || !usable(deps, source)) return null
  return openSource(deps, source)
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

function openSource(deps: Deps, source: MusicSourceRecord): OpenMusicSource | null {
  const platform = deps.musicPlatforms.get(source.platform)
  if (!platform || !source.indexOrigin || source.indexOrigin !== deps.musicIndex.url) return null
  return { source, platform, session: platform.open({ externalAccountId: source.externalAccountId }) }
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
