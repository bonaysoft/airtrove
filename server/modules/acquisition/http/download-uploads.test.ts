import type { Env } from '@server/env'
import { NoArchivableFilesError } from '@server/kernel/errors'
import { Hono } from 'hono'
import { describe, expect, it } from 'vitest'
import { NoMatchingFilesError } from '../usecases/download-uploads'
import { manifestSchema, mapUploadError, registerDownloadUploadRoutes } from './download-uploads'
import type { AcquisitionEnv } from './env'

it('marks only a verified manifest mismatch for the downloader to report as a rejected source', async () => {
  const app = new Hono<AcquisitionEnv>()
  app.get('/', (c) => {
    const unavailable = new NoArchivableFilesError()
    expect(() => mapUploadError(c, unavailable)).toThrow(unavailable)
    return mapUploadError(c, new NoMatchingFilesError([{ path: 'extra.mkv', reason: 'extra-video' }]))
  })
  const response = await app.request('/', {}, { PUBLIC_APP_ORIGIN: 'https://app.test' } as Env)
  expect(response.status).toBe(409)
  const body = await response.json()
  expect(body).toMatchObject({
    type: 'https://app.test/problems/no-matching-files',
    detail: 'No files in this download match the requested work.',
  })
  expect(body).toMatchObject({ leftOutFiles: [{ path: 'extra.mkv', reason: 'extra-video' }] })
})

it('accepts the cid an older download node still sends beside the hashes Airtrove asks for', () => {
  const digests = { md5: 'a'.repeat(32), gcid: 'b'.repeat(40), cid: 'c'.repeat(40) }
  const files = [{ path: 'film.mkv', sizeBytes: 10, digests }]
  expect(manifestSchema.parse({ files }).files).toEqual(files)
})

describe('a manifest with and without tags [spec: downloads/nodes/report-tags]', () => {
  const tags = {
    album: 'Abbey Road',
    albumArtist: 'The Beatles',
    artist: 'The Beatles',
    title: 'Something',
    discNumber: 1,
    trackNumber: 2,
  }

  it('accepts the files a node that reports no tags submits, unchanged', () => {
    const files = [
      { path: 'a/01.flac', sizeBytes: 10, fileIdx: 0 },
      { path: 'a/cover.jpg', sizeBytes: 5 },
    ]
    expect(manifestSchema.parse({ files }).files).toEqual(files)
  })

  it('takes the tags and duration a node read from each file', () => {
    const parsed = manifestSchema.parse({
      files: [{ path: 'a/x.flac', sizeBytes: 10, fileIdx: 0, tags, durationMs: 182_000 }],
    })
    expect(parsed.files[0]).toEqual({ path: 'a/x.flac', sizeBytes: 10, fileIdx: 0, tags, durationMs: 182_000 })
  })

  it('ignores tags that do not validate rather than refusing the download', () => {
    const parsed = manifestSchema.parse({
      files: [
        { path: 'a/x.flac', sizeBytes: 10, tags: { ...tags, trackNumber: 0 }, durationMs: -1 },
        { path: 'a/y.flac', sizeBytes: 10, tags: { ...tags, title: 'x'.repeat(2000) } },
      ],
    })
    expect(parsed.files.map((f) => [f.tags, f.durationMs])).toEqual([
      [undefined, undefined],
      [undefined, undefined],
    ])
    expect(manifestSchema.safeParse({ files: [{ path: 'a/x.flac', sizeBytes: 10, unknown: 1 }] }).success).toBe(false)
  })
})

it('[spec: cloud-drives/parts-follow-hash] refuses malformed or unaligned part hash states before issuing a grant', async () => {
  const app = new Hono<AcquisitionEnv>()
  registerDownloadUploadRoutes(app)
  const id = '00000000-0000-7000-8000-000000000001'
  const state = '0123456789abcdef0123456789abcdef01234567'
  for (const query of [
    `partNumbers=2&sha1States=${'z'.repeat(40)}`,
    `partNumbers=2&sha1States=${state.slice(1)}`,
    `partNumbers=2,3&sha1States=${state}`,
  ]) {
    const response = await app.request(`/downloads/${id}/uploads/${id}/part-grants?${query}`, {}, {
      PUBLIC_APP_ORIGIN: 'https://app.test',
    } as Env)
    expect(response.status).toBe(422)
    expect(await response.json()).toMatchObject({ type: 'https://app.test/problems/validation-error' })
  }
})
