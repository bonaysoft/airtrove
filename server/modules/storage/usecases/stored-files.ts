import { readBoundedBody } from '@server/kernel/bounded-body'
import { ResourceUnavailableError } from '@server/kernel/errors'
import type { PlaybackRoute, StorageKind } from '@shared/types/storage'
import { playlistEntry, rewritePlaylist } from '../domain/hls-playlist'
import type {
  StorageConfig,
  StorageDeps,
  StorageGateway,
  StoredFileAccess,
  StoredFileAccessCache,
  StoredFileProxy,
  StoredFileRequest,
} from '../ports'
import { resolveStorageConfig } from './storages'

export interface StoredFileDeps {
  storageGateways?: Partial<Record<StorageKind, StorageGateway>>
  storedFileAccessCache?: StoredFileAccessCache
}

const PLAYBACK_LINK_TTL_SECONDS = 3600

export const STORED_FILE_ACCESS_TTL_SECONDS = 600

export type StoredFileOpening = StoredFileAccess | { kind: 'missing' } | { kind: 'unsupported'; storage: StorageKind }

export async function openStoredFile(
  deps: StorageDeps,
  credentialsSecret: string,
  input: { storageId: string; objectKey: string; located: boolean; route?: PlaybackRoute },
): Promise<StoredFileOpening> {
  const opening = await openFromDrive(deps, credentialsSecret, input)
  if (opening.kind !== 'proxy' && opening.kind !== 'hls') return opening
  const route = input.route ?? (await deps.storagesRepo?.getEnabled(input.storageId))?.options.playbackRoute
  return alongRoute(opening, route)
}

// [spec: cloud-drives/playback-line-chosen]
function alongRoute(
  opening: Extract<StoredFileAccess, { request: StoredFileRequest }>,
  route: PlaybackRoute | undefined,
): StoredFileAccess {
  if (!route || route === 'airtrove') return opening
  if (route !== 'direct') return { ...opening, request: { ...opening.request, relay: route } }
  if (opening.kind === 'hls' || Object.keys(opening.request.headers).length > 0)
    throw new ArchivedFileError(
      'link-unsupported',
      "This drive's links need its sign-in, so they cannot be read directly.",
    )
  return { kind: 'redirect', location: opening.request.url }
}

async function openFromDrive(
  deps: StorageDeps,
  credentialsSecret: string,
  input: { storageId: string; objectKey: string; located: boolean },
): Promise<StoredFileOpening> {
  const cacheKey = [input.located ? 'key' : 'upload', input.storageId, input.objectKey].join('\u0000')
  const cached = await deps.storedFileAccessCache?.get(cacheKey)
  if (cached) return cached
  const { config } = await resolveStorageConfig(deps, credentialsSecret, input.storageId)
  const gateway = requireStorageGateway(deps, config.kind)
  const key = input.located ? input.objectKey : await gateway.locateUpload(config, input.objectKey)
  if (!key) return { kind: 'missing' }
  const access = await storedFileAccess(gateway, config, key)
  if (!access) return { kind: 'unsupported', storage: config.kind }
  await deps.storedFileAccessCache?.put(cacheKey, access, STORED_FILE_ACCESS_TTL_SECONDS)
  return access
}

export async function storedFileAccess(
  gateway: StorageGateway,
  config: StorageConfig,
  key: string,
): Promise<StoredFileAccess | null> {
  if (gateway.createDownloadLink) {
    const location = await gateway.createDownloadLink(config, {
      objectKey: key,
      expiresInSeconds: PLAYBACK_LINK_TTL_SECONDS,
    })
    return { kind: 'redirect', location }
  }
  if (gateway.createDownloadRequest) {
    const request = await gateway.createDownloadRequest(config, { objectKey: key })
    return { kind: request.hls ? 'hls' : 'proxy', request }
  }
  return null
}

export function requireStorageGateway(deps: StoredFileDeps, kind: StorageConfig['kind']): StorageGateway {
  const gateway = deps.storageGateways?.[kind]
  if (!gateway) throw new ResourceUnavailableError('Storage gateway is not configured.')
  return gateway
}

export type ArchivedFileStream =
  | { kind: 'redirect'; location: string }
  | { kind: 'proxied'; response: Response }
  | { kind: 'playlist'; body: string }

export type HlsLink = (path: readonly number[]) => string

const PLAYLIST_MAX_BYTES = 4 * 1024 * 1024

export class ArchivedFileError extends Error {
  constructor(
    readonly reason: 'file-not-found' | 'link-unsupported',
    message: string,
  ) {
    super(message)
    this.name = 'ArchivedFileError'
  }
}

export async function openArchivedFile(
  deps: StorageDeps & { storedFileProxy: StoredFileProxy },
  credentialsSecret: string,
  input: {
    storageId: string
    objectKey: string
    range?: string
    method: 'GET' | 'HEAD'
    hls?: HlsLink
    route?: PlaybackRoute
  },
): Promise<ArchivedFileStream> {
  const access = await openArchivedAccess(deps, credentialsSecret, input)
  if (access.kind === 'redirect') return { kind: 'redirect', location: access.location }
  if (access.kind === 'hls' && input.hls)
    return streamHls(deps, access.request, { ...input, path: [], link: input.hls })
  const response = await deps.storedFileProxy.fetch(access.request, { method: input.method, range: input.range })
  return { kind: 'proxied', response }
}

// [spec: cloud-drives/quark-hls-playback]
export async function openArchivedFilePart(
  deps: StorageDeps & { storedFileProxy: StoredFileProxy },
  credentialsSecret: string,
  input: {
    storageId: string
    objectKey: string
    path: readonly number[]
    range?: string
    method: 'GET' | 'HEAD'
    hls: HlsLink
  },
): Promise<ArchivedFileStream> {
  const access = await openArchivedAccess(deps, credentialsSecret, input)
  if (access.kind !== 'hls') throw new ArchivedFileError('file-not-found', 'The file is not streamed in parts.')
  return streamHls(deps, access.request, { ...input, link: input.hls })
}

async function openArchivedAccess(
  deps: StorageDeps,
  credentialsSecret: string,
  input: { storageId: string; objectKey: string; route?: PlaybackRoute },
): Promise<StoredFileAccess> {
  const access = await openStoredFile(deps, credentialsSecret, {
    storageId: input.storageId,
    objectKey: input.objectKey,
    located: false,
    route: input.route,
  })
  if (access.kind === 'missing') {
    throw new ArchivedFileError('file-not-found', 'The archived file is no longer in its storage.')
  }
  if (access.kind === 'unsupported') {
    throw new ArchivedFileError('link-unsupported', 'The storage cannot hand out a playback link.')
  }
  return access
}

async function streamHls(
  deps: { storedFileProxy: StoredFileProxy },
  request: StoredFileRequest,
  input: { path: readonly number[]; range?: string; method: 'GET' | 'HEAD'; link: HlsLink },
): Promise<ArchivedFileStream> {
  const domains = request.hls?.domains ?? []
  const upstream = (url: string): StoredFileRequest => {
    const host = new URL(url).hostname
    const trusted = domains.some((domain) => host === domain || host.endsWith(`.${domain}`))
    return { url, headers: trusted ? request.headers : {}, getOnly: true, relay: request.relay }
  }
  let url = request.url
  for (let depth = 0; ; depth++) {
    const response = await deps.storedFileProxy.fetch(upstream(url), { method: 'GET' })
    if (!response.ok) return { kind: 'proxied', response }
    const text = new TextDecoder().decode(await readBoundedBody(response, PLAYLIST_MAX_BYTES))
    if (depth === input.path.length) {
      return { kind: 'playlist', body: rewritePlaylist(text, url, (index) => input.link([...input.path, index])) }
    }
    const entry = playlistEntry(text, url, input.path[depth])
    if (!entry?.url) throw new ArchivedFileError('file-not-found', 'The stream has no such part.')
    url = entry.url
    if (entry.playlist) continue
    if (depth !== input.path.length - 1) throw new ArchivedFileError('file-not-found', 'The stream has no such part.')
    const part = await deps.storedFileProxy.fetch(upstream(url), { method: input.method, range: input.range })
    return { kind: 'proxied', response: part }
  }
}
