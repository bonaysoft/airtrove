import type { Env } from '@server/env'
import { ResourceConflictError } from '@server/kernel/errors'
import { sanitizeDownloadPathComponent } from '@shared/download-metadata'
import type { Deps } from './deps'
import { resolveTorrentResourceRef } from './download-resource-ref'
import { resolveDownloadSource } from './downloaders'
import { issueLocalDownloadTicket } from './local-download-ticket'

export async function prepareLocalDownload(deps: Deps, env: Env, userId: string, resourceRef: string) {
  const secret = localDownloadSecret(env)
  const release = await resolveTorrentResourceRef(secret, userId, resourceRef)
  if (release.sourceType === 'http') {
    const filename = sanitizeDownloadPathComponent(release.title, 'release', 180)
    const ticket = await issueLocalDownloadTicket(secret, {
      userId,
      resourceRef: '',
      sourceType: 'http',
      uri: (await resolveDownloadSource(deps, { sourceType: 'http', uri: release.uri })).uri,
      filename,
    })
    return { ...ticket, sourceType: 'http' as const, uri: '', filename }
  }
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
