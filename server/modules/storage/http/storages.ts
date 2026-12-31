import { readResourceConfig } from '@server/config'
import type { Env } from '@server/env'
import {
  isAdministrator,
  pageRepresentation,
  problem,
  requireAdminMiddleware,
  requireMergePatch,
  setPageLinks,
} from '@server/kernel/http'
import {
  DEVICE_DRIVES,
  FOLDER_STORAGE_KINDS,
  isCookieCloudPrimaryDrive,
  isDeviceDrive,
  PLAYBACK_ROUTES,
  STORAGE_KINDS,
  type StorageChoice,
  type StorageSummary,
  UPLOAD_ROUTES,
} from '@shared/types/storage'
import { type Context, Hono } from 'hono'
import { deleteCookie, getCookie, setCookie } from 'hono/cookie'
import { z } from 'zod'
import { CookieCloudError, type StorageFolder, ZpanOAuthError } from '../ports'
import {
  AliyunDriveAuthorizationError,
  completeAliyunDriveAuthorization,
  pollAliyunDriveScan,
  startAliyunDriveAuthorization,
  startAliyunDriveScan,
} from '../usecases/aliyundrive-authorization'
import { deleteCookieCloud, getCookieCloudSummary, syncCookieCloud } from '../usecases/cookie-cloud'
import { beginDriveSignIn, checkDriveSignIn, importDriveTokens } from '../usecases/drive-authorization'
import {
  completeGoogleDriveAuthorization,
  GoogleDriveAuthorizationError,
  startGoogleDriveAuthorization,
} from '../usecases/google-drive-authorization'
import {
  completeOneDriveAuthorization,
  OneDriveAuthorizationError,
  startOneDriveAuthorization,
} from '../usecases/onedrive-authorization'
import {
  checkStorageHealth,
  createStorage,
  deleteStorage,
  getStorage,
  getStorageChoice,
  getStorageRouting,
  listStorageChoices,
  listStorageFolders,
  listStorages,
  parseStorageEtag,
  StorageValidationError,
  storageEtag,
  testStorageConnection,
  updateStorage,
  updateStorageRouting,
} from '../usecases/storages'
import {
  completeZpanAuthorization,
  startZpanAuthorization,
  ZpanAuthorizationError,
} from '../usecases/zpan-authorization'
import type { StorageEnv } from './env'

const storageIdSchema = z.object({ storageId: z.string().uuid() })

const listQuerySchema = z.object({
  page: z.coerce.number().int().positive().default(1),
  pageSize: z.coerce.number().int().min(1).max(50).default(20),
})

const googleDriveAuthorizationSchema = z
  .object({
    clientId: z.string().trim().min(1).max(512),
    clientSecret: z.string().trim().min(1).max(512),
  })
  .strict()

const oneDriveAuthorizationSchema = z
  .object({
    clientId: z.string().trim().min(1).max(512),
    clientSecret: z.string().trim().max(512).optional(),
    tenantId: z.string().trim().max(256).optional(),
  })
  .strict()

const aliyunDriveAuthorizationSchema = z
  .object({
    clientId: z.string().trim().min(1).max(512),
    clientSecret: z.string().trim().min(1).max(512),
  })
  .strict()

const aliyunDriveScanSchema = z
  .object({
    relay: z
      .string()
      .trim()
      .max(512)
      .url()
      .refine((value) => /^https?:\/\//iu.test(value), 'Must be an http(s) URL'),
  })
  .strict()

const aliyunDriveScanCheckSchema = z.object({ scan: z.string().trim().min(1).max(8192) }).strict()

const credentialsSchema = z
  .object({
    accessKeyId: z.string().trim().min(1).max(256).optional(),
    secretAccessKey: z.string().trim().min(1).max(512).optional(),
    sessionToken: z.string().trim().max(4096).optional(),
    personalAccessToken: z
      .string()
      .trim()
      .min(1)
      .max(4096)
      .regex(/^[^\r\n]*$/u)
      .optional(),
    authorization: z.string().trim().min(1).max(8192).optional(),
    cookieCloud: z.boolean().optional(),
    clientId: z.string().trim().min(1).max(512).optional(),
    clientSecret: z.string().trim().max(512).optional(),
    refreshToken: z.string().trim().min(1).max(4096).optional(),
    tenantId: z.string().trim().max(256).optional(),
    tokenEndpoint: z.string().trim().url().optional(),
  })
  .strict()

function hasDriveGrant(kind: string, credentials: z.infer<typeof credentialsSchema>) {
  if (isCookieCloudPrimaryDrive(kind) && credentials.cookieCloud) return true
  if (kind === 'pikpak') return Boolean(credentials.personalAccessToken)
  if (kind === '123pan') return Boolean(credentials.clientId && credentials.clientSecret)
  return isDeviceDrive(kind) && Boolean(credentials.authorization)
}

const cookieCloudInputSchema = z
  .object({
    endpoint: z.string().trim().min(1).max(512).optional(),
    uuid: z.string().trim().min(1).max(128).optional(),
    password: z.string().trim().min(1).max(512).optional(),
  })
  .strict()

const directoryPathSchema = z.string().trim().max(500).nullable().optional()

const directoriesSchema = z
  .object({
    movie: directoryPathSchema,
    tv: directoryPathSchema,
    music: directoryPathSchema,
    ebook: directoryPathSchema,
    audiobook: directoryPathSchema,
  })
  .strict()

const storageRoutingSchema = z
  .object({
    routing: z
      .object({
        movie: z.string().uuid().nullable().optional(),
        tv: z.string().uuid().nullable().optional(),
        music: z.string().uuid().nullable().optional(),
        ebook: z.string().uuid().nullable().optional(),
        audiobook: z.string().uuid().nullable().optional(),
      })
      .strict(),
  })
  .strict()

const folderListingSchema = z
  .object({
    storageId: z.string().uuid().optional(),
    kind: z.enum(FOLDER_STORAGE_KINDS),
    endpoint: z.string().trim().url().optional(),
    bucket: z.string().trim().max(255).optional(),
    parent: z.string().trim().max(4096).default(''),
    credentials: credentialsSchema.optional(),
  })
  .strict()
  .superRefine((value, ctx) => {
    if (!value.storageId && !value.credentials) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['credentials'],
        message: 'Credentials or storageId is required to list folders.',
      })
    }
  })

const testStorageSchema = z
  .object({
    kind: z.enum(STORAGE_KINDS),
    endpoint: z.string().trim().url().optional(),
    bucket: z.string().trim().max(255).optional(),
    credentials: credentialsSchema,
  })
  .strict()
  .superRefine((value, ctx) => {
    if (value.kind === 's3') {
      if (!value.endpoint) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['endpoint'], message: 'S3 storage requires endpoint.' })
      }
      if (!value.bucket) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['bucket'], message: 'S3 storage requires bucket.' })
      }
      if (!value.credentials.accessKeyId) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['credentials', 'accessKeyId'],
          message: 'S3 storage requires accessKeyId.',
        })
      }
      if (!value.credentials.secretAccessKey) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['credentials', 'secretAccessKey'],
          message: 'S3 storage requires secretAccessKey.',
        })
      }
    } else if (value.kind === 'zpan') {
      if (!value.endpoint) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['endpoint'], message: 'ZPan storage requires endpoint.' })
      }
      if (!value.credentials.authorization) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['credentials', 'authorization'],
          message: 'ZPan storage requires the authorization from authorizing Airtrove in ZPan.',
        })
      }
    } else if (value.kind === 'google_drive') {
      if (!value.credentials.clientId) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['credentials', 'clientId'],
          message: 'Google Drive storage requires clientId.',
        })
      }
      if (!value.credentials.clientSecret?.trim()) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['credentials', 'clientSecret'],
          message: 'Google Drive storage requires clientSecret.',
        })
      }
      if (!value.credentials.refreshToken) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['credentials', 'refreshToken'],
          message: 'Google Drive storage requires refreshToken.',
        })
      }
    } else if (value.kind === 'onedrive') {
      if (!value.credentials.clientId) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['credentials', 'clientId'],
          message: 'OneDrive storage requires clientId.',
        })
      }
      if (!value.credentials.refreshToken) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['credentials', 'refreshToken'],
          message: 'OneDrive storage requires refreshToken.',
        })
      }
    } else if (value.kind === 'aliyundrive') {
      if (!value.credentials.authorization) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['credentials', 'authorization'],
          message: 'Aliyun Drive storage requires the authorization from authorizing Airtrove in Aliyun Drive.',
        })
      }
    } else if (!hasDriveGrant(value.kind, value.credentials)) {
      ctx.addIssue({ code: 'custom', path: ['credentials'], message: 'Sign in to the drive first.' })
    }
  })

const createStorageSchema = z
  .object({
    name: z.string().trim().min(1).max(120),
    kind: z.enum(STORAGE_KINDS),
    endpoint: z.string().trim().url().optional(),
    bucket: z.string().trim().min(1).max(255).optional(),
    region: z.string().trim().min(1).max(64).default('auto'),
    prefix: z.string().trim().max(512).nullable().optional(),
    folderPath: z.string().trim().max(512).nullable().optional(),
    directories: directoriesSchema.nullable().optional(),
    capacityBytes: z.number().int().positive().max(Number.MAX_SAFE_INTEGER).nullable().optional(),
    forcePathStyle: z.boolean().optional(),
    isDefault: z.boolean().optional(),
    isEnabled: z.boolean().optional(),
    credentials: credentialsSchema,
  })
  .strict()
  .superRefine((value, ctx) => {
    if (value.kind === 's3') {
      if (!value.endpoint) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['endpoint'], message: 'S3 storage requires endpoint.' })
      }
      if (!value.bucket) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['bucket'], message: 'S3 storage requires bucket.' })
      }
      if (!value.credentials.accessKeyId) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['credentials', 'accessKeyId'],
          message: 'S3 storage requires accessKeyId.',
        })
      }
      if (!value.credentials.secretAccessKey) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['credentials', 'secretAccessKey'],
          message: 'S3 storage requires secretAccessKey.',
        })
      }
    } else if (value.kind === 'zpan') {
      if (!value.endpoint) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['endpoint'], message: 'ZPan storage requires endpoint.' })
      }
      if (!value.credentials.authorization) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['credentials', 'authorization'],
          message: 'ZPan storage requires the authorization from authorizing Airtrove in ZPan.',
        })
      }
    } else if (value.kind === 'google_drive') {
      if (!value.credentials.clientId) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['credentials', 'clientId'],
          message: 'Google Drive storage requires clientId.',
        })
      }
      if (!value.credentials.clientSecret?.trim()) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['credentials', 'clientSecret'],
          message: 'Google Drive storage requires clientSecret.',
        })
      }
      if (!value.credentials.refreshToken) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['credentials', 'refreshToken'],
          message: 'Google Drive storage requires refreshToken.',
        })
      }
    } else if (value.kind === 'onedrive') {
      if (!value.credentials.clientId) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['credentials', 'clientId'],
          message: 'OneDrive storage requires clientId.',
        })
      }
      if (!value.credentials.refreshToken) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['credentials', 'refreshToken'],
          message: 'OneDrive storage requires refreshToken.',
        })
      }
    } else if (value.kind === 'aliyundrive') {
      if (!value.credentials.authorization) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['credentials', 'authorization'],
          message: 'Aliyun Drive storage requires the authorization from authorizing Airtrove in Aliyun Drive.',
        })
      }
    } else if (!hasDriveGrant(value.kind, value.credentials)) {
      ctx.addIssue({ code: 'custom', path: ['credentials'], message: 'Sign in to the drive first.' })
    }
    if (value.kind !== 's3' && value.capacityBytes != null) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['capacityBytes'],
        message: 'Capacity limit is only supported for S3 storages.',
      })
    }
  })

const patchStorageSchema = z
  .object({
    name: z.string().trim().min(1).max(120).optional(),
    endpoint: z.string().trim().url().optional(),
    bucket: z.string().trim().min(1).max(255).optional(),
    region: z.string().trim().min(1).max(64).optional(),
    prefix: z.string().trim().max(512).nullable().optional(),
    folderPath: z.string().trim().max(512).nullable().optional(),
    directories: directoriesSchema.nullable().optional(),
    capacityBytes: z.number().int().positive().max(Number.MAX_SAFE_INTEGER).nullable().optional(),
    forcePathStyle: z.boolean().optional(),
    isDefault: z.boolean().optional(),
    isEnabled: z.boolean().optional(),
    uploadRoute: z.enum(UPLOAD_ROUTES).optional(),
    playbackRoute: z.enum(PLAYBACK_ROUTES).optional(),
    credentials: credentialsSchema.partial().nullable().optional(),
  })
  .strict()
  .refine((value) => Object.keys(value).length > 0, { message: 'At least one field must be provided.' })

export const storageRoutes = new Hono<StorageEnv>()
registerStorageRoutes(storageRoutes)

function registerStorageRoutes(routes: Hono<StorageEnv>) {
  routes.post('/google-drive-authorizations', requireAdminMiddleware, async (c) => {
    const body = await readJsonBody(c)
    if (body === INVALID_JSON) return problem(c, 400, 'invalid-json', 'Request body must be valid JSON')
    const parsed = googleDriveAuthorizationSchema.safeParse(body)
    if (!parsed.success) return validationProblem(c, parsed.error, 'body')
    const { appOrigin } = readResourceConfig(c.env)
    const started = await startGoogleDriveAuthorization(c.get('deps'), credentialsSecret(c), {
      clientId: parsed.data.clientId,
      clientSecret: parsed.data.clientSecret,
      redirectUri: googleDriveRedirectUri(appOrigin),
    })
    setCookie(c, GOOGLE_DRIVE_AUTHORIZATION_COOKIE, started.transaction, {
      path: GOOGLE_DRIVE_COOKIE_PATH,
      httpOnly: true,
      secure: appOrigin.startsWith('https:'),
      sameSite: 'Lax',
      maxAge: Math.floor((started.expiresAt - Date.now()) / 1000),
    })
    c.header('Location', started.authorizationUrl)
    c.header('Cache-Control', 'no-store')
    return c.json({ authorizationUrl: started.authorizationUrl }, 201)
  })

  routes.get('/storages/google-drive/callback', requireAdminMiddleware, async (c) => {
    const { appOrigin } = readResourceConfig(c.env)
    const transaction = getCookie(c, GOOGLE_DRIVE_AUTHORIZATION_COOKIE)
    deleteCookie(c, GOOGLE_DRIVE_AUTHORIZATION_COOKIE, { path: GOOGLE_DRIVE_COOKIE_PATH })
    try {
      const granted = await completeGoogleDriveAuthorization(c.get('deps'), credentialsSecret(c), {
        transaction,
        state: c.req.query('state'),
        code: c.req.query('code'),
        error: c.req.query('error'),
        errorDescription: c.req.query('error_description'),
        redirectUri: googleDriveRedirectUri(appOrigin),
      })
      return authorizationPage(c, appOrigin, GOOGLE_DRIVE_AUTHORIZATION_CHANNEL, 'Google authorization', {
        type: GOOGLE_DRIVE_AUTHORIZATION_CHANNEL,
        ...granted,
      })
    } catch (error) {
      return authorizationPage(c, appOrigin, GOOGLE_DRIVE_AUTHORIZATION_CHANNEL, 'Google authorization', {
        type: GOOGLE_DRIVE_AUTHORIZATION_CHANNEL,
        error: googleDriveAuthorizationFailure(error),
      })
    }
  })

  routes.post('/onedrive-authorizations', requireAdminMiddleware, async (c) => {
    const body = await readJsonBody(c)
    if (body === INVALID_JSON) return problem(c, 400, 'invalid-json', 'Request body must be valid JSON')
    const parsed = oneDriveAuthorizationSchema.safeParse(body)
    if (!parsed.success) return validationProblem(c, parsed.error, 'body')
    const { appOrigin } = readResourceConfig(c.env)
    const started = await startOneDriveAuthorization(c.get('deps'), credentialsSecret(c), {
      tenantId: parsed.data.tenantId?.trim() || ONEDRIVE_DEFAULT_TENANT_ID,
      clientId: parsed.data.clientId,
      clientSecret: parsed.data.clientSecret?.trim() || null,
      redirectUri: oneDriveRedirectUri(appOrigin),
    })
    setCookie(c, ONEDRIVE_AUTHORIZATION_COOKIE, started.transaction, {
      path: ONEDRIVE_COOKIE_PATH,
      httpOnly: true,
      secure: appOrigin.startsWith('https:'),
      sameSite: 'Lax',
      maxAge: Math.floor((started.expiresAt - Date.now()) / 1000),
    })
    c.header('Location', started.authorizationUrl)
    c.header('Cache-Control', 'no-store')
    return c.json({ authorizationUrl: started.authorizationUrl }, 201)
  })

  routes.get('/storages/onedrive/callback', requireAdminMiddleware, async (c) => {
    const { appOrigin } = readResourceConfig(c.env)
    const transaction = getCookie(c, ONEDRIVE_AUTHORIZATION_COOKIE)
    deleteCookie(c, ONEDRIVE_AUTHORIZATION_COOKIE, { path: ONEDRIVE_COOKIE_PATH })
    try {
      const granted = await completeOneDriveAuthorization(c.get('deps'), credentialsSecret(c), {
        transaction,
        state: c.req.query('state'),
        code: c.req.query('code'),
        error: c.req.query('error'),
        errorDescription: c.req.query('error_description'),
        redirectUri: oneDriveRedirectUri(appOrigin),
      })
      return authorizationPage(c, appOrigin, ONEDRIVE_AUTHORIZATION_CHANNEL, 'Microsoft authorization', {
        type: ONEDRIVE_AUTHORIZATION_CHANNEL,
        ...granted,
      })
    } catch (error) {
      return authorizationPage(c, appOrigin, ONEDRIVE_AUTHORIZATION_CHANNEL, 'Microsoft authorization', {
        type: ONEDRIVE_AUTHORIZATION_CHANNEL,
        error: oneDriveAuthorizationFailure(error),
      })
    }
  })

  routes.post('/aliyundrive-authorizations', requireAdminMiddleware, async (c) => {
    const body = await readJsonBody(c)
    if (body === INVALID_JSON) return problem(c, 400, 'invalid-json', 'Request body must be valid JSON')
    const parsed = aliyunDriveAuthorizationSchema.safeParse(body)
    if (!parsed.success) return validationProblem(c, parsed.error, 'body')
    const { appOrigin } = readResourceConfig(c.env)
    const started = await startAliyunDriveAuthorization(c.get('deps'), credentialsSecret(c), {
      client: parsed.data,
      redirectUri: aliyunDriveRedirectUri(appOrigin),
    })
    setCookie(c, ALIYUNDRIVE_AUTHORIZATION_COOKIE, started.transaction, {
      path: ALIYUNDRIVE_COOKIE_PATH,
      httpOnly: true,
      secure: appOrigin.startsWith('https:'),
      sameSite: 'Lax',
      maxAge: Math.floor((started.expiresAt - Date.now()) / 1000),
    })
    c.header('Location', started.authorizationUrl)
    c.header('Cache-Control', 'no-store')
    return c.json({ authorizationUrl: started.authorizationUrl }, 201)
  })

  routes.post('/drive-authorizations', requireAdminMiddleware, async (c) => {
    const body = await readJsonBody(c)
    const parsed = z
      .strictObject({
        kind: z.enum(DEVICE_DRIVES),
        appKey: z.string().trim().min(1).max(256).optional(),
        clientId: z.string().trim().min(1).max(256),
        clientSecret: z.string().trim().min(1).max(512).optional(),
      })
      .refine((value) => !['baidu', 'quark'].includes(value.kind) || Boolean(value.clientSecret))
      .refine((value) => value.kind !== 'mobile' || Boolean(value.appKey && value.clientSecret))
      .safeParse(body)
    if (!parsed.success) return validationProblem(c, parsed.error, 'body')
    c.header('Cache-Control', 'private, no-store')
    return c.json(
      await beginDriveSignIn(c.get('deps'), credentialsSecret(c), {
        ...parsed.data,
        ...(parsed.data.kind === 'mobile'
          ? { redirectUri: new URL('/admin/storages', readResourceConfig(c.env).appOrigin).href }
          : {}),
      }),
      201,
    )
  })
  routes.post('/drive-authorization-checks', requireAdminMiddleware, async (c) => {
    const parsed = z
      .union([
        z.strictObject({ scan: z.string().min(1).max(8192) }),
        z.strictObject({
          kind: z.literal('quark'),
          source: z.literal('openlist'),
          clientId: z.string().trim().min(1).max(256),
          clientSecret: z.string().trim().min(1).max(512),
          accessToken: z.string().trim().min(1).max(1024),
          refreshToken: z.string().trim().min(1).max(1024),
        }),
        z.strictObject({
          kind: z.literal('baidu'),
          source: z.literal('openlist'),
          relay: z.string().trim().url().max(512),
          accessToken: z.string().trim().min(1).max(4096),
          refreshToken: z.string().trim().min(1).max(4096),
        }),
      ])
      .safeParse(await readJsonBody(c))
    if (!parsed.success) return validationProblem(c, parsed.error, 'body')
    c.header('Cache-Control', 'private, no-store')
    if ('scan' in parsed.data)
      return c.json(await checkDriveSignIn(c.get('deps'), credentialsSecret(c), parsed.data.scan))
    if (parsed.data.kind === 'baidu') {
      return c.json(
        await importDriveTokens(c.get('deps'), credentialsSecret(c), {
          kind: 'baidu',
          clientId: parsed.data.relay,
          accessToken: parsed.data.accessToken,
          refreshToken: parsed.data.refreshToken,
        }),
      )
    }
    return c.json(await importDriveTokens(c.get('deps'), credentialsSecret(c), parsed.data))
  })

  routes.post('/aliyundrive-scans', requireAdminMiddleware, async (c) => {
    const body = await readJsonBody(c)
    if (body === INVALID_JSON) return problem(c, 400, 'invalid-json', 'Request body must be valid JSON')
    const parsed = aliyunDriveScanSchema.safeParse(body)
    if (!parsed.success) return validationProblem(c, parsed.error, 'body')
    const started = await startAliyunDriveScan(c.get('deps'), credentialsSecret(c), parsed.data)
    c.header('Cache-Control', 'no-store')
    return c.json(started, 201)
  })

  routes.post('/aliyundrive-scan-checks', requireAdminMiddleware, async (c) => {
    const body = await readJsonBody(c)
    if (body === INVALID_JSON) return problem(c, 400, 'invalid-json', 'Request body must be valid JSON')
    const parsed = aliyunDriveScanCheckSchema.safeParse(body)
    if (!parsed.success) return validationProblem(c, parsed.error, 'body')
    c.header('Cache-Control', 'no-store')
    return c.json(await pollAliyunDriveScan(c.get('deps'), credentialsSecret(c), parsed.data.scan))
  })

  routes.get('/storages/aliyundrive/callback', requireAdminMiddleware, async (c) => {
    const { appOrigin } = readResourceConfig(c.env)
    const transaction = getCookie(c, ALIYUNDRIVE_AUTHORIZATION_COOKIE)
    deleteCookie(c, ALIYUNDRIVE_AUTHORIZATION_COOKIE, { path: ALIYUNDRIVE_COOKIE_PATH })
    try {
      const granted = await completeAliyunDriveAuthorization(c.get('deps'), credentialsSecret(c), {
        transaction,
        state: c.req.query('state'),
        code: c.req.query('code'),
        error: c.req.query('error'),
        errorDescription: c.req.query('error_description'),
        redirectUri: aliyunDriveRedirectUri(appOrigin),
      })
      return authorizationPage(c, appOrigin, ALIYUNDRIVE_AUTHORIZATION_CHANNEL, 'Aliyun Drive authorization', {
        type: ALIYUNDRIVE_AUTHORIZATION_CHANNEL,
        ...granted,
      })
    } catch (error) {
      return authorizationPage(c, appOrigin, ALIYUNDRIVE_AUTHORIZATION_CHANNEL, 'Aliyun Drive authorization', {
        type: ALIYUNDRIVE_AUTHORIZATION_CHANNEL,
        error: aliyunDriveAuthorizationFailure(error),
      })
    }
  })

  routes.get('/zpan-authorization', requireAdminMiddleware, async (c) => {
    const { appOrigin } = readResourceConfig(c.env)
    try {
      const started = await startZpanAuthorization(c.get('deps'), credentialsSecret(c), {
        endpoint: c.req.query('endpoint') ?? '',
        redirectUri: zpanRedirectUri(appOrigin),
      })
      setCookie(c, ZPAN_AUTHORIZATION_COOKIE, started.transaction, {
        path: ZPAN_COOKIE_PATH,
        httpOnly: true,
        secure: appOrigin.startsWith('https:'),
        sameSite: 'Lax',
        maxAge: Math.floor((started.expiresAt - Date.now()) / 1000),
      })
      return c.redirect(started.authorizationUrl, 302)
    } catch (error) {
      return zpanAuthorizationResult(c, appOrigin, { error: zpanAuthorizationFailure(error) })
    }
  })

  routes.get('/storages/zpan/callback', requireAdminMiddleware, async (c) => {
    const { appOrigin } = readResourceConfig(c.env)
    const transaction = getCookie(c, ZPAN_AUTHORIZATION_COOKIE)
    deleteCookie(c, ZPAN_AUTHORIZATION_COOKIE, { path: ZPAN_COOKIE_PATH })
    try {
      const completed = await completeZpanAuthorization(c.get('deps'), credentialsSecret(c), {
        transaction,
        state: c.req.query('state'),
        code: c.req.query('code'),
        error: c.req.query('error'),
        errorDescription: c.req.query('error_description'),
        redirectUri: zpanRedirectUri(appOrigin),
      })
      return zpanAuthorizationResult(c, appOrigin, completed)
    } catch (error) {
      return zpanAuthorizationResult(c, appOrigin, { error: zpanAuthorizationFailure(error) })
    }
  })

  routes.post('/storage-folder-listings', requireAdminMiddleware, async (c) => {
    const body = await readJsonBody(c)
    if (body === INVALID_JSON) return problem(c, 400, 'invalid-json', 'Request body must be valid JSON')
    const parsed = folderListingSchema.safeParse(body)
    if (!parsed.success) return validationProblem(c, parsed.error, 'body')
    let listing: { items: StorageFolder[]; authorization: string | null }
    try {
      listing = await listStorageFolders(c.get('deps'), credentialsSecret(c), parsed.data)
    } catch (error) {
      return problem(
        c,
        502,
        'storage-unavailable',
        'The storage is unavailable',
        error instanceof Error ? error.message : 'The drive did not answer.',
      )
    }
    c.header('Cache-Control', 'no-store')
    return c.json(
      { items: listing.items, ...(listing.authorization ? { authorization: listing.authorization } : {}) },
      200,
    )
  })

  routes.post('/storage-tests', requireAdminMiddleware, async (c) => {
    const body = await readJsonBody(c)
    if (body === INVALID_JSON) return problem(c, 400, 'invalid-json', 'Request body must be valid JSON')
    const parsed = testStorageSchema.safeParse(body)
    if (!parsed.success) return validationProblem(c, parsed.error, 'body')
    let result: { status: 'online'; message: string }
    try {
      result = await testStorageConnection(c.get('deps'), credentialsSecret(c), parsed.data)
    } catch (error) {
      return problem(
        c,
        502,
        'storage-unavailable',
        'The storage is unavailable',
        error instanceof Error ? error.message : 'The storage did not answer.',
      )
    }
    c.header('Cache-Control', 'no-store')
    return c.json(result, 200)
  })

  routes.get('/storages', async (c) => {
    const parsed = listQuerySchema.safeParse(c.req.query())
    if (!parsed.success) return validationProblem(c, parsed.error, 'query')
    const { page, pageSize } = parsed.data
    const deps = c.get('deps')
    let result: { items: StorageSummary[] | StorageChoice[]; total: number }
    if (isAdministrator(c)) {
      result = await listStorages(deps, parsed.data)
    } else {
      const choices = await listStorageChoices(deps)
      result = { items: choices.slice((page - 1) * pageSize, page * pageSize), total: choices.length }
    }
    setPageLinks(c, parsed.data, result.total)
    return c.json(pageRepresentation(result.items, page, pageSize, result.total))
  })

  routes.get('/cookie-cloud', requireAdminMiddleware, async (c) => {
    const summary = await getCookieCloudSummary(c.get('deps'))
    c.header('Cache-Control', 'private, no-store')
    return c.json(summary)
  })

  routes.put('/cookie-cloud', requireAdminMiddleware, async (c) => {
    const body = await readJsonBody(c)
    if (body === INVALID_JSON) return problem(c, 400, 'invalid-json', 'Request body must be valid JSON')
    const parsed = cookieCloudInputSchema.safeParse(body)
    if (!parsed.success) return validationProblem(c, parsed.error, 'body')
    try {
      const summary = await syncCookieCloud(c.get('deps'), parsed.data)
      c.header('Cache-Control', 'private, no-store')
      return c.json(summary)
    } catch (error) {
      if (error instanceof CookieCloudError) {
        if (error.reason === 'not_found') return problem(c, 404, 'cookie-cloud-not-found', error.message)
        if (error.reason === 'config' || error.reason === 'decryption') {
          return problem(c, 422, 'cookie-cloud-invalid', error.message)
        }
        return problem(c, 502, 'cookie-cloud-unavailable', error.message)
      }
      throw error
    }
  })

  routes.delete('/cookie-cloud', requireAdminMiddleware, async (c) => {
    await deleteCookieCloud(c.get('deps'))
    return c.body(null, 204)
  })

  routes.get('/storage-routing', requireAdminMiddleware, async (c) => {
    const routing = await getStorageRouting(c.get('deps'))
    c.header('Cache-Control', 'private, no-store')
    return c.json({ routing })
  })

  routes.put('/storage-routing', requireAdminMiddleware, async (c) => {
    const body = await readJsonBody(c)
    if (body === INVALID_JSON) return problem(c, 400, 'invalid-json', 'Request body must be valid JSON')
    const parsed = storageRoutingSchema.safeParse(body)
    if (!parsed.success) return validationProblem(c, parsed.error, 'body')
    try {
      const routing = await updateStorageRouting(c.get('deps'), parsed.data.routing)
      return c.json({ routing })
    } catch (error) {
      if (error instanceof StorageValidationError) {
        return fieldValidationProblem(c, error.field, error.message)
      }
      throw error
    }
  })

  routes.post('/storages', requireAdminMiddleware, async (c) => {
    const body = await readJsonBody(c)
    if (body === INVALID_JSON) return problem(c, 400, 'invalid-json', 'Request body must be valid JSON')
    const parsed = createStorageSchema.safeParse(body)
    if (!parsed.success) return validationProblem(c, parsed.error, 'body')

    let item: StorageSummary
    try {
      item = await createStorage(c.get('deps'), credentialsSecret(c), parsed.data)
    } catch (error) {
      if (error instanceof StorageValidationError) {
        return fieldValidationProblem(c, error.field, error.message)
      }
      throw error
    }
    c.header('Location', `${readResourceConfig(c.env).appOrigin}/api/storages/${item.id}`)
    c.header('ETag', storageEtag(item))
    c.header('Cache-Control', 'no-transform')
    if (prefersMinimal(c)) {
      c.header('Preference-Applied', 'return=minimal')
      return c.body(null, 204)
    }
    return c.json(item, 201)
  })

  routes.get('/storages/:storageId', async (c) => {
    const params = storageIdSchema.safeParse(c.req.param())
    if (!params.success) return validationProblem(c, params.error, 'path')
    if (!isAdministrator(c)) {
      const choice = await getStorageChoice(c.get('deps'), params.data.storageId)
      if (!choice) return problem(c, 404, 'not-found', 'Storage not found')
      return c.json(choice)
    }
    const item = await getStorage(c.get('deps'), params.data.storageId)
    if (!item) return problem(c, 404, 'not-found', 'Storage not found')
    c.header('ETag', storageEtag(item))
    c.header('Cache-Control', 'no-transform')
    return c.json(item)
  })

  routes.patch('/storages/:storageId', requireAdminMiddleware, async (c) => {
    const unsupported = requireMergePatch(c)
    if (unsupported) return unsupported
    const params = storageIdSchema.safeParse(c.req.param())
    if (!params.success) return validationProblem(c, params.error, 'path')

    const ifMatch = c.req.header('If-Match')?.trim()
    if (!ifMatch) {
      return problem(c, 428, 'precondition-required', 'Precondition required', 'If-Match header is required.')
    }
    const expectedUpdatedAt = parseStorageEtag(ifMatch, params.data.storageId)
    if (expectedUpdatedAt === null) {
      return problem(c, 412, 'precondition-failed', 'Precondition failed', 'If-Match ETag does not match.')
    }

    const body = await readJsonBody(c)
    if (body === INVALID_JSON) return problem(c, 400, 'invalid-json', 'Request body must be valid JSON')
    const parsed = patchStorageSchema.safeParse(body)
    if (!parsed.success) return validationProblem(c, parsed.error, 'body')

    let item: StorageSummary | null
    try {
      item = await updateStorage(
        c.get('deps'),
        credentialsSecret(c),
        params.data.storageId,
        expectedUpdatedAt,
        parsed.data,
      )
    } catch (error) {
      if (error instanceof StorageValidationError) {
        return fieldValidationProblem(c, error.field, error.message)
      }
      throw error
    }
    if (!item) return problem(c, 404, 'not-found', 'Storage not found')

    c.header('ETag', storageEtag(item))
    c.header('Cache-Control', 'no-transform')
    if (prefersMinimal(c)) {
      c.header('Preference-Applied', 'return=minimal')
      return c.body(null, 204)
    }
    return c.json(item)
  })

  routes.delete('/storages/:storageId', requireAdminMiddleware, async (c) => {
    const params = storageIdSchema.safeParse(c.req.param())
    if (!params.success) return validationProblem(c, params.error, 'path')
    const ifMatch = c.req.header('If-Match')?.trim()
    let expectedUpdatedAt: number | undefined
    if (ifMatch) {
      const parsed = parseStorageEtag(ifMatch, params.data.storageId)
      if (parsed === null) {
        return problem(c, 412, 'precondition-failed', 'Precondition failed', 'If-Match ETag does not match.')
      }
      expectedUpdatedAt = parsed
    }
    const deleted = await deleteStorage(c.get('deps'), params.data.storageId, expectedUpdatedAt)
    if (!deleted) return problem(c, 404, 'not-found', 'Storage not found')
    return c.body(null, 204)
  })

  routes.get('/storages/:storageId/health', requireAdminMiddleware, async (c) => {
    const params = storageIdSchema.safeParse(c.req.param())
    if (!params.success) return validationProblem(c, params.error, 'path')
    const health = await checkStorageHealth(c.get('deps'), credentialsSecret(c), params.data.storageId)
    if (!health) return problem(c, 404, 'not-found', 'Storage not found')
    c.header('Cache-Control', 'private, no-store')
    return c.json(health)
  })
}

const ZPAN_AUTHORIZATION_COOKIE = 'zpan_authorization'
const ZPAN_COOKIE_PATH = '/api/storages/zpan'
const GOOGLE_DRIVE_AUTHORIZATION_COOKIE = 'google_drive_authorization'
const GOOGLE_DRIVE_AUTHORIZATION_CHANNEL = 'google-drive-authorization'
const GOOGLE_DRIVE_COOKIE_PATH = '/api/storages/google-drive'
const ONEDRIVE_AUTHORIZATION_COOKIE = 'onedrive_authorization'
const ONEDRIVE_AUTHORIZATION_CHANNEL = 'onedrive-authorization'
const ONEDRIVE_COOKIE_PATH = '/api/storages/onedrive'
const ONEDRIVE_DEFAULT_TENANT_ID = 'common'
const ALIYUNDRIVE_AUTHORIZATION_COOKIE = 'aliyundrive_authorization'
const ALIYUNDRIVE_AUTHORIZATION_CHANNEL = 'aliyundrive-authorization'
const ALIYUNDRIVE_COOKIE_PATH = '/api/storages/aliyundrive'

function zpanRedirectUri(appOrigin: string): string {
  return `${appOrigin}/api/storages/zpan/callback`
}

function googleDriveRedirectUri(appOrigin: string): string {
  return `${appOrigin}/api/storages/google-drive/callback`
}

function oneDriveRedirectUri(appOrigin: string): string {
  return `${appOrigin}/api/storages/onedrive/callback`
}

function aliyunDriveRedirectUri(appOrigin: string): string {
  return `${appOrigin}/api/storages/aliyundrive/callback`
}

function aliyunDriveAuthorizationFailure(error: unknown): string {
  if (error instanceof AliyunDriveAuthorizationError) return error.message
  logAuthorizationFailure('storage.aliyundrive.authorization.failed', error)
  return 'The Aliyun Drive authorization could not be completed.'
}

function zpanAuthorizationFailure(error: unknown): string {
  if (error instanceof ZpanAuthorizationError || error instanceof ZpanOAuthError) return error.message
  logAuthorizationFailure('storage.zpan.authorization.failed', error)
  return 'The ZPan authorization could not be completed.'
}

function googleDriveAuthorizationFailure(error: unknown): string {
  if (error instanceof GoogleDriveAuthorizationError) return error.message
  logAuthorizationFailure('storage.google-drive.authorization.failed', error)
  return 'The Google authorization could not be completed.'
}

function oneDriveAuthorizationFailure(error: unknown): string {
  if (error instanceof OneDriveAuthorizationError) return error.message
  logAuthorizationFailure('storage.onedrive.authorization.failed', error)
  return 'The Microsoft authorization could not be completed.'
}

function logAuthorizationFailure(event: string, error: unknown): void {
  console.error(
    JSON.stringify({
      event,
      errorClass: error instanceof Error ? error.name : 'UnknownError',
      message: error instanceof Error ? error.message : String(error),
    }),
  )
}

function zpanAuthorizationResult(
  c: Context<StorageEnv>,
  appOrigin: string,
  result: { endpoint: string; authorization: string } | { error: string },
) {
  return authorizationPage(c, appOrigin, 'zpan-authorization', 'ZPan authorization', {
    type: 'zpan-authorization',
    ...result,
  })
}

function authorizationPage(
  c: Context<StorageEnv>,
  appOrigin: string,
  channel: string,
  title: string,
  message: { type: string; error?: string },
) {
  const json = JSON.stringify(message).replace(/</gu, '\\u003c')
  const text = message.error ?? 'Airtrove is authorized. You can close this window.'
  c.header('Cache-Control', 'no-store')
  c.header('Referrer-Policy', 'no-referrer')
  return c.html(
    `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${escapeHtml(title)}</title></head><body style="font-family:system-ui,sans-serif;padding:24px"><p>${escapeHtml(text)}</p><script>(function(){var m=${json};try{var c=new BroadcastChannel(${JSON.stringify(channel)});c.postMessage(m);c.close();}catch(e){}if(window.opener){window.opener.postMessage(m,${JSON.stringify(appOrigin)});}window.close();})();</script></body></html>`,
  )
}

function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/gu, (char) => `&#${char.charCodeAt(0)};`)
}

const INVALID_JSON = Symbol('invalid-json')

async function readJsonBody(c: Context<StorageEnv>): Promise<unknown> {
  try {
    return await c.req.json()
  } catch {
    return INVALID_JSON
  }
}

export function credentialsSecret(c: { env: Env }): string {
  const secret = c.env.connectorCredentialsSecret?.trim()
  if (!secret || secret.length < 32) {
    throw new Error('The connector credentials secret must be at least 32 characters.')
  }
  return secret
}

function prefersMinimal(c: Context<StorageEnv>): boolean {
  const prefer = c.req.header('Prefer') ?? ''
  return prefer
    .split(',')
    .map((token) => token.trim().toLowerCase())
    .includes('return=minimal')
}

function fieldValidationProblem(c: Context<StorageEnv>, field: string, detail: string) {
  const escaped = field.replaceAll('~', '~0').replaceAll('/', '~1')
  return problem(c, 422, 'validation-error', 'Request validation failed', VALIDATION_DETAIL, {
    errors: [{ pointer: `#/body/${escaped}`, detail }],
  })
}

function validationProblem(c: Context<StorageEnv>, error: z.ZodError, section: 'body' | 'query' | 'path') {
  return problem(c, 422, 'validation-error', 'Request validation failed', VALIDATION_DETAIL, {
    errors: error.issues.map((issue) => ({
      pointer: `#/${section}${issue.path.length ? `/${issue.path.map((segment) => String(segment).replaceAll('~', '~0').replaceAll('/', '~1')).join('/')}` : ''}`,
      detail: issue.message,
    })),
  })
}

const VALIDATION_DETAIL = 'One or more request values are invalid.'
