import { readResourceConfig } from '@server/config'
import { IdempotencyConflictError } from '@server/kernel/errors'
import { problem } from '@server/kernel/http'
import type { Context, Hono } from 'hono'
import { z } from 'zod'
import {
  InvalidDownloadUploadTokenError,
  UploadTokenScopeMismatchError,
  verifyDownloadUploadToken,
} from '../usecases/download-upload-token'
import {
  cancelDownloadUpload,
  completeDownloadUpload,
  createDownloadUploadPartGrants,
  downloadUploadEtag,
  getDownloadUpload,
  ManifestProofRequired,
  NoMatchingFilesError,
  openDownloadUploadChallenge,
  submitDownloadManifest,
} from '../usecases/download-uploads'
import { relayUploadPart } from '../usecases/upload-relay'
import { forwardTest } from '../usecases/upload-test'
import type { AcquisitionEnv } from './env'

const downloadIdParamSchema = z.object({ downloadId: z.string().uuid() })
const uploadParamsSchema = z.object({ downloadId: z.string().uuid(), uploadId: z.string().uuid() })

const tagText = z.string().trim().min(1).max(1024).optional()
const tagNumber = z.number().int().positive().max(9999).optional()

const fileTagsSchema = z
  .object({
    album: tagText,
    albumArtist: tagText,
    artist: tagText,
    title: tagText,
    discNumber: tagNumber,
    trackNumber: tagNumber,
  })
  .strict()

const md5 = z.string().regex(/^[0-9a-f]{32}$/u)
const sha1 = z.string().regex(/^[0-9a-f]{40}$/u)
const sample = z.base64().min(4).max(12)
const digestSchema = z.strictObject({
  md5: md5.optional(),
  sha1: sha1.optional(),
  sha256: z
    .string()
    .regex(/^[0-9a-f]{64}$/u)
    .optional(),
  gcid: sha1.optional(),
  cid: sha1.optional(),
  prefixSha1: sha1.optional(),
  prefixMd5: md5.optional(),
  partMd5: z.array(md5).min(1).max(50000).optional(),
  partSizeBytes: z
    .number()
    .int()
    .positive()
    .max(100 * 1024 * 1024)
    .optional(),
  proof: z
    .union([
      z.strictObject({ key: z.string().min(1).max(1024), sha1 }),
      z.strictObject({ key: z.string().min(1).max(256), codes: z.tuple([sample, sample]) }),
    ])
    .optional(),
})

export const manifestSchema = z
  .object({
    files: z
      .array(
        z
          .object({
            path: z.string().trim().min(1).max(1024),
            sizeBytes: z.number().int().positive(),
            fileIdx: z.number().int().min(0).nullable().optional(),
            tags: fileTagsSchema.optional().catch(undefined),
            durationMs: z.number().int().positive().optional().catch(undefined),
            digests: digestSchema.optional(),
            contentHash: z
              .object({
                sha1: z.string().regex(/^[0-9a-fA-F]{40}$/u),
                proof: z.string().regex(/^[A-Za-z0-9+/]{0,16}={0,2}$/u),
              })
              .strict()
              .optional(),
          })
          .strict(),
      )
      .min(1)
      .max(10_000),
    partSizeBytes: z
      .number()
      .int()
      .positive()
      .max(100 * 1024 * 1024)
      .optional(),
    uploadModes: z.array(z.string().trim().min(1).max(64)).max(16).optional(),
    uploadTicket: z.string().min(1).max(8192).optional(),
  })
  .strict()

const partGrantsSchema = z
  .object({
    partNumbers: z.array(z.number().int().positive()).min(1).max(50),
  })
  .strict()

const partGrantsQuerySchema = z
  .object({
    partNumbers: z
      .string()
      .regex(/^[1-9][0-9]{0,5}(?:,[1-9][0-9]{0,5}){0,49}$/u)
      .transform((value) => value.split(',').map(Number)),
    sha1States: z
      .string()
      .regex(/^(?:[0-9a-f]{40})(?:,[0-9a-f]{40}){0,49}$/u)
      .transform((value) => value.split(','))
      .optional(),
  })
  .strict()
  .refine((query) => query.sha1States === undefined || query.sha1States.length === query.partNumbers.length)

const completionSchema = z
  .object({
    parts: z
      .array(
        z
          .object({
            partNumber: z.number().int().positive(),
            etag: z.string().trim().min(1).max(256),
          })
          .strict(),
      )
      .min(1),
  })
  .strict()

export function registerDownloadUploadRoutes(routes: Hono<AcquisitionEnv>) {
  routes.put('/downloads/:downloadId/manifest', async (c) => {
    const params = downloadIdParamSchema.safeParse(c.req.param())
    if (!params.success) return problem(c, 422, 'validation-error', 'Invalid downloadId')

    const auth = await authenticateUploadToken(c)
    if (auth instanceof Response) return auth

    const body = await safeJson(c)
    if (body === INVALID_JSON) return problem(c, 400, 'invalid-json', 'Request body must be valid JSON')
    const parsed = manifestSchema.safeParse(body)
    if (!parsed.success) return problem(c, 422, 'validation-error', 'Request validation failed')

    try {
      const files = await submitDownloadManifest(c.get('deps'), credentialsSecret(c), auth, {
        downloadId: params.data.downloadId,
        files: parsed.data.files.map((file) => ({ ...file, fileIdx: file.fileIdx ?? null })),
        partSizeBytes: parsed.data.partSizeBytes,
        uploadModes: parsed.data.uploadModes,
        uploadTicket: parsed.data.uploadTicket,
      })
      c.header('Cache-Control', 'private, no-store')
      return c.json({ files })
    } catch (error) {
      return mapUploadError(c, error)
    }
  })

  routes.post('/downloads/:downloadId/upload-challenges', async (c) => {
    const params = downloadIdParamSchema.safeParse(c.req.param())
    if (!params.success) return problem(c, 422, 'validation-error', 'Invalid downloadId')

    const auth = await authenticateUploadToken(c)
    if (auth instanceof Response) return auth

    try {
      const challenge = await openDownloadUploadChallenge(
        c.get('deps'),
        credentialsSecret(c),
        auth,
        params.data.downloadId,
      )
      c.header('Cache-Control', 'private, no-store')
      if (challenge?.algorithms && c.req.header('X-Airtrove-Upload-Digests') !== '1')
        return problem(c, 409, 'node-outdated', 'This storage needs a newer download node. Update the node and retry.')
      return c.json({ challenge }, 201)
    } catch (error) {
      return mapUploadError(c, error)
    }
  })

  routes.put('/downloads/:downloadId/uploads/:uploadId/parts/:partNumber', async (c) => {
    const params = uploadParamsSchema
      .extend({ partNumber: z.coerce.number().int().positive() })
      .safeParse(c.req.param())
    const size = Number(c.req.header('Content-Length'))
    const body = c.req.raw.body
    const token = /^Bearer\s+part_(\S+)$/iu.exec(c.req.header('Authorization') ?? '')?.[1]
    if (!token) return mapUploadError(c, new InvalidDownloadUploadTokenError())
    if (
      !params.success ||
      !body ||
      !Number.isSafeInteger(size) ||
      size <= 0 ||
      c.req.header('Content-Encoding') ||
      new URL(c.req.url).search
    )
      return problem(c, 422, 'validation-error', 'Expected one unencoded upload part of a known length.')
    try {
      const etag = await relayUploadPart(c.get('deps'), credentialsSecret(c), { ...params.data, size, body, token })
      if (etag instanceof Response) return etag
      c.header('Cache-Control', 'private, no-store, no-transform')
      c.header('ETag', etag.startsWith('"') ? etag : `"${etag}"`)
      return c.body(null, 204)
    } catch (error) {
      return mapUploadError(c, error)
    }
  })

  routes.get('/downloads/:downloadId/uploads/:uploadId', async (c) => {
    const params = uploadParamsSchema.safeParse(c.req.param())
    if (!params.success) return problem(c, 422, 'validation-error', 'Invalid path parameters')

    const auth = await authenticateUploadToken(c)
    if (auth instanceof Response) return auth

    try {
      const session = await getDownloadUpload(c.get('deps'), auth, params.data.downloadId, params.data.uploadId)
      c.header('ETag', downloadUploadEtag(session))
      c.header('Cache-Control', 'no-transform')
      return c.json(session)
    } catch (error) {
      return mapUploadError(c, error)
    }
  })

  routes.get('/downloads/:downloadId/uploads/:uploadId/part-grants', async (c) => {
    const params = uploadParamsSchema.safeParse(c.req.param())
    if (!params.success) return problem(c, 422, 'validation-error', 'Invalid path parameters')
    const query = partGrantsQuerySchema.safeParse(c.req.query())
    if (!query.success) return problem(c, 422, 'validation-error', 'Request validation failed')

    const auth = await authenticateUploadToken(c)
    if (auth instanceof Response) return auth

    try {
      const result = await createDownloadUploadPartGrants(
        c.get('deps'),
        credentialsSecret(c),
        auth,
        params.data.downloadId,
        params.data.uploadId,
        query.data.partNumbers,
        query.data.sha1States,
      )
      c.header('Cache-Control', 'private, no-store')
      return c.json(result)
    } catch (error) {
      return mapUploadError(c, error)
    }
  })

  routes.post('/downloads/:downloadId/uploads/:uploadId/part-grants', async (c) => {
    const params = uploadParamsSchema.safeParse(c.req.param())
    if (!params.success) return problem(c, 422, 'validation-error', 'Invalid path parameters')

    const auth = await authenticateUploadToken(c)
    if (auth instanceof Response) return auth

    const body = await safeJson(c)
    if (body === INVALID_JSON) return problem(c, 400, 'invalid-json', 'Request body must be valid JSON')
    const parsed = partGrantsSchema.safeParse(body)
    if (!parsed.success) return problem(c, 422, 'validation-error', 'Request validation failed')

    try {
      const result = await createDownloadUploadPartGrants(
        c.get('deps'),
        credentialsSecret(c),
        auth,
        params.data.downloadId,
        params.data.uploadId,
        parsed.data.partNumbers,
      )
      const grants = new URL(
        `/api/downloads/${encodeURIComponent(params.data.downloadId)}/uploads/${encodeURIComponent(params.data.uploadId)}/part-grants`,
        c.req.url,
      )
      grants.searchParams.set('partNumbers', result.grants.map((grant) => grant.partNumber).join(','))
      c.header('Cache-Control', 'private, no-store')
      c.header('Location', grants.toString())
      return c.json(result, 201)
    } catch (error) {
      return mapUploadError(c, error)
    }
  })

  for (const [outcome, status] of [
    ['completion', 'completed'],
    ['cancellation', 'canceled'],
  ] as const) {
    routes.get(`/downloads/:downloadId/uploads/:uploadId/${outcome}`, async (c) => {
      const params = uploadParamsSchema.safeParse(c.req.param())
      if (!params.success) return problem(c, 422, 'validation-error', 'Invalid path parameters')

      const auth = await authenticateUploadToken(c)
      if (auth instanceof Response) return auth

      try {
        const session = await getDownloadUpload(c.get('deps'), auth, params.data.downloadId, params.data.uploadId)
        if (session.status !== status) return problem(c, 404, 'not-found', `The upload has no ${outcome}`)
        c.header('ETag', downloadUploadEtag(session))
        c.header('Cache-Control', 'no-transform')
        return c.json(session)
      } catch (error) {
        return mapUploadError(c, error)
      }
    })
  }

  routes.put('/downloads/:downloadId/uploads/:uploadId/completion', async (c) => {
    const params = uploadParamsSchema.safeParse(c.req.param())
    if (!params.success) return problem(c, 422, 'validation-error', 'Invalid path parameters')

    const auth = await authenticateUploadToken(c)
    if (auth instanceof Response) return auth

    const body = await safeJson(c)
    if (body === INVALID_JSON) return problem(c, 400, 'invalid-json', 'Request body must be valid JSON')
    const parsed = completionSchema.safeParse(body)
    if (!parsed.success) return problem(c, 422, 'validation-error', 'Request validation failed')

    try {
      const { session, created } = await completeDownloadUpload(
        c.get('deps'),
        credentialsSecret(c),
        auth,
        params.data.downloadId,
        params.data.uploadId,
        parsed.data.parts,
      )
      c.header(
        'Location',
        `${new URL(c.req.url).origin}/api/downloads/${params.data.downloadId}/uploads/${params.data.uploadId}/completion`,
      )
      c.header('ETag', downloadUploadEtag(session))
      c.header('Cache-Control', 'no-transform')
      return c.json(session, created ? 201 : 200)
    } catch (error) {
      return mapUploadError(c, error)
    }
  })

  routes.put('/downloads/:downloadId/uploads/:uploadId/cancellation', async (c) => {
    const params = uploadParamsSchema.safeParse(c.req.param())
    if (!params.success) return problem(c, 422, 'validation-error', 'Invalid path parameters')

    const auth = await authenticateUploadToken(c)
    if (auth instanceof Response) return auth

    try {
      const { session, created } = await cancelDownloadUpload(
        c.get('deps'),
        credentialsSecret(c),
        auth,
        params.data.downloadId,
        params.data.uploadId,
      )
      c.header(
        'Location',
        `${new URL(c.req.url).origin}/api/downloads/${params.data.downloadId}/uploads/${params.data.uploadId}/cancellation`,
      )
      c.header('ETag', downloadUploadEtag(session))
      c.header('Cache-Control', 'no-transform')
      return c.json(session, created ? 201 : 200)
    } catch (error) {
      return mapUploadError(c, error)
    }
  })
}

const INVALID_JSON = Symbol('invalid-json')

async function safeJson(c: Context<AcquisitionEnv>): Promise<unknown> {
  try {
    return await c.req.json()
  } catch {
    return INVALID_JSON
  }
}

export async function authenticateUploadToken(c: Context<AcquisitionEnv>) {
  const header = c.req.header('Authorization') ?? ''
  const match = header.match(/^Bearer\s+(.+)$/iu)
  if (!match?.[1]) {
    c.header('WWW-Authenticate', 'Bearer realm="upload"')
    return problem(c, 401, 'authentication-required', 'Upload bearer token is required')
  }
  try {
    return {
      ...(await verifyDownloadUploadToken(uploadTokenSecret(c), match[1])),
      resourceUrl: readResourceConfig(c.env).resourceUrl,
    }
  } catch (error) {
    if (error instanceof InvalidDownloadUploadTokenError) {
      c.header('WWW-Authenticate', 'Bearer realm="upload", error="invalid_token"')
      return problem(c, 401, 'invalid-token', error.message)
    }
    throw error
  }
}

export function mapUploadError(c: Context<AcquisitionEnv>, error: unknown) {
  if (error instanceof ManifestProofRequired) {
    c.header('Cache-Control', 'private, no-store')
    return problem(c, 409, 'upload-proof-required', error.message, undefined, { proof: error.proof })
  }
  if (error instanceof InvalidDownloadUploadTokenError) {
    c.header('WWW-Authenticate', 'Bearer realm="upload", error="invalid_token"')
    return problem(c, 401, 'invalid-token', error.message)
  }
  if (error instanceof UploadTokenScopeMismatchError) {
    return problem(c, 403, 'forbidden', error.message)
  }
  if (error instanceof NoMatchingFilesError) {
    return problem(c, 409, 'no-matching-files', error.message, undefined, { leftOutFiles: error.leftOutFiles })
  }
  if (error instanceof IdempotencyConflictError) {
    return problem(c, 422, 'idempotency-conflict', error.message)
  }
  throw error
}

function uploadTokenSecret(c: Context<AcquisitionEnv>): string {
  return c.env.downloadResourceRefSecret
}

function credentialsSecret(c: Context<AcquisitionEnv>): string {
  const secret = c.env.connectorCredentialsSecret?.trim()
  if (!secret || secret.length < 32) {
    throw new Error('The connector credentials secret must be at least 32 characters.')
  }
  return secret
}

export function registerUploadTestPart(routes: Hono<AcquisitionEnv>) {
  routes.put('/upload-test-parts/:id', async (c) => {
    const token = /^Bearer (\S+)$/iu.exec(c.req.header('Authorization') ?? '')?.[1]
    const request = c.req.raw
    try {
      const result =
        token &&
        request.body &&
        (await forwardTest(
          c.get('deps'),
          credentialsSecret(c),
          c.req.param('id'),
          token,
          request.body,
          Number(c.req.header('Content-Length')),
          request.cf?.colo as string | undefined,
        ))
      if (!result) {
        c.header('WWW-Authenticate', 'Bearer realm="upload"')
        return problem(c, 401, 'invalid-token', 'Invalid upload test grant.')
      }
      if (result.colo) c.header('X-Airtrove-Colo', result.colo)
      return c.body(null, 204)
    } catch {
      return problem(c, 502, 'upload-test-failed', 'The upload test could not finish.')
    }
  })
}
