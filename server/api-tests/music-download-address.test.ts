import { env } from 'cloudflare:test'
import { createDeps } from '@server/composition'
import type { Env } from '@server/env'
import { cancelDownload } from '@server/modules/acquisition'
import { newDownloadRecord } from '@server/modules/acquisition/domain/download'
import { signMusicDownloadKey } from '@server/modules/acquisition/usecases/music-download-address'
import { resolveMusicTrackDownload } from '@server/modules/acquisition/usecases/music-downloads'
import {
  encryptConnectorCredentials,
  encryptConnectorPayload,
} from '@server/modules/platform/domain/connector-credentials'
import { expect, it, vi } from 'vitest'

const CREDENTIALS_SECRET = '0123456789abcdef0123456789abcdef'
const RESOURCE_REF_SECRET = 'fedcba9876543210fedcba9876543210'
const testEnv = {
  ...env,
  MUSIC_INDEX_URL: 'https://index.test',
  MUSIC_INDEX_KEY: 'test-key',
  connectorCredentialsSecret: CREDENTIALS_SECRET,
  downloadResourceRefSecret: RESOURCE_REF_SECRET,
  DOWNLOADER_HUB: undefined,
  JOBS: { send: async () => undefined },
} as never as Env

it('serves a song’s signed address while its download runs, and refuses it once the download is canceled', async () => {
  const now = Date.now()
  await env.DB.batch([
    env.DB.prepare(
      "INSERT INTO users (id, name, email, role, created_at, updated_at) VALUES ('member', 'Member', 'member@app.test', 'user', ?, ?)",
    ).bind(now, now),
    env.DB.prepare(
      "INSERT INTO downloaders (id, kind, endpoint, credentials_encrypted, created_at, updated_at) VALUES ('node', 'agent', '', ?, ?, ?)",
    ).bind(await encryptConnectorPayload(CREDENTIALS_SECRET, {}), now, now),
    env.DB.prepare(
      "INSERT INTO music_sources (id, platform, external_account_id, index_origin, credentials_encrypted, created_at, updated_at) VALUES ('source-1', 'netease', '42', 'https://index.test', ?, ?, ?)",
    ).bind(await encryptConnectorCredentials(CREDENTIALS_SECRET, ['MUSIC_U=instance-account']), now, now),
  ])
  const resolve = vi.fn(async () => ({
    url: 'https://m701.music.126.net/sunrise.mp3',
    headers: {},
    quality: 'exhigh' as const,
    extension: 'mp3',
  }))
  const deps = {
    ...createDeps(testEnv),
    musicPlatforms: new Map([
      ['netease', { id: 'netease', capabilities: ['download'], open: () => ({ resolve }) }],
    ]) as never,
  }
  const [trackId] = await deps.songsRepo.record([
    {
      provider: 'netease',
      externalId: '123',
      title: 'Sunrise',
      artists: [],
      coverUrl: null,
      durationMs: null,
      album: null,
    },
  ])
  const download = newDownloadRecord({
    userId: 'member',
    idempotencyKey: 'request:song',
    requestHash: 'request:song',
    resourceRef: 'music-track:netease:track:123',
    resourceKind: 'music_track',
    resourceKey: 'netease:track:123',
    downloaderId: 'node',
    storageId: null,
    infoHash: null,
    spec: { sourceType: 'http', uri: `https://app.test/api/music/tracks/${trackId}/content`, tags: [] },
    isAutoRouted: true,
  })
  expect(await deps.downloadsRepo.create(download)).toBe(true)
  const key = await signMusicDownloadKey(RESOURCE_REF_SECRET, {
    downloadId: download.id,
    trackId: trackId as string,
    quality: 'exhigh',
    expiresAt: now + 60_000,
  })

  await expect(resolveMusicTrackDownload(deps, testEnv, trackId as string, key)).resolves.toMatchObject({
    resource: { url: 'https://m701.music.126.net/sunrise.mp3' },
  })
  expect(resolve).toHaveBeenCalledWith({ trackId: '123', quality: 'exhigh', durationMs: null })

  await cancelDownload(deps, 'member', download.id)
  await expect(resolveMusicTrackDownload(deps, testEnv, trackId as string, key)).rejects.toMatchObject({ status: 401 })
  expect(resolve).toHaveBeenCalledOnce()
})
