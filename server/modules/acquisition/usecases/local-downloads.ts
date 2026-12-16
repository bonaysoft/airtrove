import type { Env } from '@server/env'
import { ResourceConflictError } from '@server/kernel/errors'
import { sanitizeDownloadPathComponent } from '@shared/download-metadata'
import type { Deps } from './deps'
import { parseMusicTrackResourceRef, resolveTorrentResourceRef } from './download-resource-ref'
import { resolveDownloadSource } from './downloaders'
import { issueLocalDownloadTicket } from './local-download-ticket'
import { resolveIndexMusicDownload, resolveLocalMusicDownload } from './music-downloads'

export async function prepareLocalDownload(deps: Deps, env: Env, userId: string, resourceRef: string) {
  const secret = localDownloadSecret(env)
  const musicKey = parseMusicTrackResourceRef(resourceRef)
  if (musicKey) {
    return musicTicket(secret, userId, resourceRef, await resolveLocalMusicDownload(deps, env, userId, musicKey))
  }
  const release = await resolveTorrentResourceRef(secret, userId, resourceRef)
  let source: Awaited<ReturnType<typeof resolveDownloadSource>>
  try {
    source = await resolveDownloadSource(deps, release)
  } catch (cause) {
    throw new LocalDownloadUnavailableError('The local download source could not be resolved.', { cause })
  }
  if (!URL.canParse(source.uri)) throw new ResourceConflictError('The resource has no supported local download source.')
  const uri = new URL(source.uri)
  if (source.sourceType === 'magnet' ? uri.protocol !== 'magnet:' : !['http:', 'https:'].includes(uri.protocol)) {
    throw new ResourceConflictError('The resource has no supported local download source.')
  }
  const filename = `${sanitizeDownloadPathComponent(release.title.replace(/\.torrent$/i, ''), 'release', 180)}.torrent`
  const ticket = await issueLocalDownloadTicket(secret, {
    userId,
    resourceRef: '',
    sourceType: source.sourceType,
    uri: source.uri,
    filename,
  })
  return { ...ticket, sourceType: source.sourceType, uri: source.sourceType === 'magnet' ? source.uri : '', filename }
}

export class LocalDownloadUnavailableError extends Error {}

export function localDownloadSecret(env: Env): string {
  return env.downloadResourceRefSecret
}

export async function prepareIndexDownload(
  deps: Deps,
  env: Env,
  userId: string,
  track: Awaited<ReturnType<Deps['musicIndex']['search']>>[number],
) {
  return musicTicket(localDownloadSecret(env), userId, '', await resolveIndexMusicDownload(deps, env, track))
}

async function musicTicket(
  secret: string,
  userId: string,
  resourceRef: string,
  { filename, resource, tags }: Awaited<ReturnType<typeof resolveLocalMusicDownload>>,
) {
  const ticket = await issueLocalDownloadTicket(secret, {
    userId,
    resourceRef,
    sourceType: 'http',
    uri: '',
    filename,
    mediaType: resource.contentType ?? 'application/octet-stream',
    music: { resource, tags },
  })
  return {
    ...ticket,
    sourceType: 'http' as const,
    uri: '',
    filename,
    mediaType: resource.contentType ?? 'application/octet-stream',
  }
}
