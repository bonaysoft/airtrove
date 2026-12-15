import type { Env } from '@server/env'
import { NoArchivableFilesError } from '@server/kernel/errors'
import { Hono } from 'hono'
import { expect, it } from 'vitest'
import { NoMatchingFilesError } from '../usecases/download-uploads'
import { mapUploadError } from './download-uploads'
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
