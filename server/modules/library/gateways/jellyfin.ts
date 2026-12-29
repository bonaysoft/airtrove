import { ResourceNotFoundError, ResourceUnavailableError } from '@server/kernel/errors'
import {
  type Identity,
  type MediaServerUser,
  resolveAppPasswordSession,
  signInWithAppPassword,
  signOutAppPasswordSession,
} from '@server/modules/identity'
import { displayPath, pathInStorage, type StoredFileAccess } from '@server/modules/storage'
import { RELAY_REGIONS, type RelayRegion } from '@shared/types/storage'
import type {
  AuthAdapter,
  JellyfinClientInfo,
  JellyfinDeps,
  JellyfinUser,
  LyricsProvider,
  MusicGenres,
  PlayTarget,
  StorageProvider,
  StorageRegistry,
} from '@tftt/airfin-core'
import { createGenreGroups, musicGenreArtwork } from '../domain/music-genres'
import { FETCHED_SUBTITLE_STORAGE_ID } from '../domain/subtitle-search'
import type { LibraryDeps } from '../usecases/deps'
import { storedFilePlayback } from '../usecases/library-files'
import { readTrackLyrics } from '../usecases/lyrics'
import { readStoredRange } from './stored-file-range'

export type JellyfinGatewayDeps = LibraryDeps & Pick<Identity, 'appPasswordsRepo'>

export async function createJellyfinMusicGenres(
  deps: Pick<LibraryDeps, 'musicGenreGraph'>,
  origin: string,
): Promise<MusicGenres> {
  return {
    group: createGenreGroups(await deps.musicGenreGraph()).group,
    cover(name) {
      const artwork = musicGenreArtwork(name)
      return artwork ? `${origin}/music-genres/${artwork}-v1.png` : undefined
    },
  }
}

export function createJellyfinAuth(deps: JellyfinGatewayDeps): AuthAdapter {
  return {
    async authenticateByName({ username, password, client }) {
      const result = await signInWithAppPassword(deps, { username, password, client: clientDetails(client) })
      return result ? { user: toJellyfinUser(result.user), accessToken: result.accessToken } : null
    },
    async authenticateToken(token) {
      const user = await resolveAppPasswordSession(deps, token)
      return user ? toJellyfinUser(user) : null
    },
    async getUser(userId) {
      const user = await deps.appPasswordsRepo.getUser(userId)
      return user ? toJellyfinUser(user) : null
    },
    async listUsers() {
      return (await deps.appPasswordsRepo.listUsers()).map(toJellyfinUser)
    },
    async logout(token) {
      await signOutAppPasswordSession(deps, token)
    },
  }
}

const RELAY_HEADER = 'x-airtrove-relay'

function readTargetOf(access: StoredFileAccess): PlayTarget {
  return access.kind === 'redirect'
    ? { mode: 'redirect', url: access.location }
    : { mode: 'proxy', url: access.request.url, headers: access.request.headers }
}

function playTargetOf(access: StoredFileAccess): PlayTarget {
  const target = readTargetOf(access)
  if (access.kind === 'redirect' || target.mode === 'redirect' || !access.request.relay) return target
  return { ...target, headers: { ...target.headers, [RELAY_HEADER]: access.request.relay } }
}

export function createJellyfinPlayTargetFetch(
  deps: Pick<LibraryDeps, 'storedFileProxy'>,
): NonNullable<JellyfinDeps['fetchPlayTarget']> {
  return async (url, { method, headers, signal }) => {
    let range: string | null = null
    const conditions: Record<string, string> = {}
    const requestHeaders: Record<string, string> = {}
    let relay: RelayRegion | undefined
    headers.forEach((value, name) => {
      const lower = name.toLowerCase()
      if (lower === 'range') range = value
      else if (lower === 'if-range' || lower === 'if-none-match' || lower === 'if-modified-since') {
        conditions[lower] = value
      } else if (lower === RELAY_HEADER) relay = RELAY_REGIONS.find((region) => region === value)
      else requestHeaders[name] = value
    })
    return deps.storedFileProxy.fetch(
      { url, headers: requestHeaders, ...(relay ? { relay } : {}) },
      { method, range: range ?? undefined, conditions, signal },
    )
  }
}

export function createJellyfinLyrics(deps: JellyfinGatewayDeps, credentialsSecret: string): LyricsProvider {
  return {
    missing: (itemIds) => deps.trackLyricsRepo.itemsWithout(itemIds),
    async read(fileId) {
      try {
        return { text: (await readTrackLyrics(deps, credentialsSecret, fileId)).text }
      } catch (error) {
        if (error instanceof ResourceNotFoundError) return null
        throw error
      }
    },
  }
}

export function createJellyfinStorageRegistry(
  deps: JellyfinGatewayDeps,
  credentialsSecret: () => string,
): StorageRegistry {
  return {
    get(storageId) {
      if (storageId === FETCHED_SUBTITLE_STORAGE_ID) return fetchedSubtitleStorage(deps)
      const open = (key: string) => storedFilePlayback(deps, credentialsSecret(), storageId, key)
      const rangeTargets = new Map<string, Promise<PlayTarget>>()
      return {
        storageId,
        getPlayTarget: async (key) => playTargetOf(await open(key)),
        async readSmallFile(key) {
          const target = readTargetOf(await open(key))
          const response = await fetch(target.url, target.mode === 'proxy' ? { headers: target.headers } : undefined)
          if (!response.ok)
            throw new Error(`Reading ${key} from storage ${storageId} failed with HTTP ${response.status}.`)
          return response.text()
        },
        async readRange(key, offset, length) {
          let target = rangeTargets.get(key)
          if (!target) {
            target = open(key).then(readTargetOf)
            rangeTargets.set(key, target)
          }
          return readStoredRange(await target, offset, length)
        },
      }
    },
  }
}

export function createJellyfinDisplayPath(
  deps: Pick<LibraryDeps, 'storagesRepo'>,
): NonNullable<JellyfinDeps['displayPath']> {
  const { storagesRepo } = deps
  if (!storagesRepo) throw new ResourceUnavailableError('Storages repository is not configured.')
  const storages = new Map<string, ReturnType<typeof storagesRepo.get>>()
  return async ({ storageId, path }) => {
    if (storageId === FETCHED_SUBTITLE_STORAGE_ID) return path
    let loading = storages.get(storageId)
    if (!loading) {
      loading = storagesRepo.get(storageId)
      storages.set(storageId, loading)
    }
    const storage = await loading
    return storage ? pathInStorage(storage, path) : displayPath(path)
  }
}

function fetchedSubtitleStorage(deps: JellyfinGatewayDeps): StorageProvider {
  return {
    storageId: FETCHED_SUBTITLE_STORAGE_ID,
    async getPlayTarget(key) {
      throw new Error(`Fetched subtitle ${key} is not a playable file.`)
    },
    async readSmallFile(key) {
      const subtitle = await deps.fetchedSubtitlesRepo.get(key)
      if (!subtitle) throw new Error(`Fetched subtitle ${key} no longer exists.`)
      return subtitle.content
    },
  }
}

function toJellyfinUser(user: MediaServerUser): JellyfinUser {
  return { id: user.id, name: user.name, isAdmin: user.role === 'admin', allowedLibraryIds: null }
}

function clientDetails(client: JellyfinClientInfo) {
  return {
    client: client.client ?? null,
    device: client.device ?? null,
    deviceId: client.deviceId ?? null,
    version: client.version ?? null,
  }
}
