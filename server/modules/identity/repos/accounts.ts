import { passkey as passkeyPlugin } from '@better-auth/passkey'
import type { AppConfig } from '@server/config'
import type { createDb } from '@server/db/client'
import { account, passkey, session, signInLockouts, user, verification } from '@server/db/schema'
import { generateUuidV7 } from '@server/kernel/domain/uuidv7'
import { closeLive, type LiveEventsGateway } from '@server/modules/platform'
import { NO_WEEKLY_QUOTAS } from '@shared/types/requests'
import { betterAuth } from 'better-auth'
import { drizzleAdapter } from 'better-auth/adapters/drizzle'
import { APIError, createAuthMiddleware, isAPIError } from 'better-auth/api'
import { admin } from 'better-auth/plugins'
import { and, eq, isNull, sql } from 'drizzle-orm'
import { MIN_PASSWORD_LENGTH } from '../domain/credentials'
import type { Accounts, AuthenticatedUser, Mailer, UserSettings } from '../ports'

type Db = ReturnType<typeof createDb>

export const LOCKOUT_FAILURES = 5
export const LOCKOUT_MS = 5 * 60_000
export const RESET_LINK_SECONDS = 30 * 60

export function createAccounts(
  db: Db,
  config: AppConfig,
  mailer: Mailer | undefined,
  userSettings: UserSettings,
  live?: LiveEventsGateway,
): Accounts {
  let auth: ReturnType<typeof createAuth> | undefined
  const instance = () => {
    auth ??= createAuth(db, config, mailer, userSettings, live)
    return auth
  }

  return {
    passwordResetByEmail: Boolean(mailer),

    handle(request) {
      return instance().handler(request)
    },

    async getSession(headers) {
      const result = await instance().api.getSession({ headers })
      if (!result) return null
      return {
        id: result.session.id,
        expiresAt: result.session.expiresAt.toISOString(),
        user: toUser(result.user),
      }
    },

    async setupRequired() {
      const rows = await db.select({ id: user.id }).from(user).limit(1)
      return rows.length === 0
    },

    async createFirstAdministrator(input, headers) {
      const context = await instance().$context
      const passwordHash = await context.password.hash(input.password)
      const now = Date.now()
      const id = generateUuidV7(now)
      const d1 = db.$client
      const [claimed] = await d1.batch([
        d1
          .prepare(
            `INSERT INTO users (id, name, email, email_verified, role, disabled, must_change_password, created_at, updated_at)
             SELECT ?, ?, ?, 0, 'admin', 0, 0, ?, ? WHERE NOT EXISTS (SELECT 1 FROM users)`,
          )
          .bind(id, input.name, input.email, now, now),
        d1
          .prepare(
            `INSERT INTO accounts (id, account_id, provider_id, user_id, password, created_at, updated_at)
             SELECT ?, ?, 'credential', ?, ?, ?, ? WHERE EXISTS (SELECT 1 FROM users WHERE id = ?)`,
          )
          .bind(generateUuidV7(now), id, id, passwordHash, now, now, id),
      ])
      if (claimed.meta.changes !== 1) return null
      const signedIn = await instance().api.signInEmail({
        body: { email: input.email, password: input.password },
        headers,
        returnHeaders: true,
      })
      return signedIn.headers
    },

    async createMember(input) {
      const context = await instance().$context
      const passwordHash = await context.password.hash(input.password)
      const now = Date.now()
      const id = generateUuidV7(now)
      await db.$client.batch([
        db.$client
          .prepare(
            `INSERT INTO users (id, name, email, email_verified, role, disabled, must_change_password, created_at, updated_at)
             VALUES (?, ?, ?, 0, 'user', 0, 0, ?, ?)`,
          )
          .bind(id, input.name, input.email, now, now),
        db.$client
          .prepare(
            `INSERT INTO accounts (id, account_id, provider_id, user_id, password, created_at, updated_at)
             VALUES (?, ?, 'credential', ?, ?, ?, ?)`,
          )
          .bind(generateUuidV7(now), id, id, passwordHash, now, now),
      ])
      return id
    },

    async signIn(email, password, headers) {
      const signedIn = await instance().api.signInEmail({
        body: { email, password },
        headers,
        returnHeaders: true,
      })
      return signedIn.headers
    },

    async replacePassword(userId, password) {
      const context = await instance().$context
      const credential = (await context.internalAdapter.findAccounts(userId)).find(
        (item) => item.providerId === 'credential',
      )
      if (!credential?.password) throw new Error('The account has no password to replace.')
      if (await context.password.verify({ hash: credential.password, password })) return false
      await context.internalAdapter.updatePassword(userId, await context.password.hash(password))
      await context.internalAdapter.updateUser(userId, { mustChangePassword: false })
      return true
    },
  }
}

function createAuth(
  db: Db,
  config: AppConfig,
  mailer: Mailer | undefined,
  userSettings: UserSettings,
  live?: LiveEventsGateway,
) {
  const lockouts = createLockouts(db)
  return betterAuth({
    appName: 'Airtrove',
    baseURL: config.appOrigin,
    basePath: '/auth',
    secret: config.authSecret,
    trustedOrigins: [config.appOrigin],
    database: drizzleAdapter(db, { provider: 'sqlite', schema: { user, session, account, verification, passkey } }),
    databaseHooks: {
      session: {
        delete: {
          async after(deleted) {
            if (typeof deleted.id !== 'string') return
            await closeLive(live, { sessionId: deleted.id })
          },
        },
      },
      user: {
        create: {
          async before(data, ctx) {
            if (ctx?.path !== '/admin/create-user') return
            return { data: { ...data, mustChangePassword: true } }
          },
          async after(created, ctx) {
            if (ctx?.path !== '/admin/create-user') return
            await userSettings.set(
              created.id,
              'request_policy',
              { autoApprove: true, weeklyQuotas: { ...NO_WEEKLY_QUOTAS } },
              Date.now(),
            )
          },
        },
      },
    },
    user: {
      additionalFields: {
        mustChangePassword: { type: 'boolean', required: false, defaultValue: false, input: false },
      },
    },
    emailAndPassword: {
      enabled: true,
      disableSignUp: true,
      autoSignIn: false,
      minPasswordLength: MIN_PASSWORD_LENGTH,
      revokeSessionsOnPasswordReset: true,
      resetPasswordTokenExpiresIn: RESET_LINK_SECONDS,
      ...(mailer
        ? {
            async sendResetPassword({ user: recipient, url }) {
              await mailer.send({ to: recipient.email, ...resetPasswordMail(url) })
            },
          }
        : {}),
    },
    rateLimit: { enabled: false },
    advanced: {
      cookiePrefix: 'app',
      useSecureCookies: true,
      database: { generateId: () => generateUuidV7() },
    },
    hooks: {
      before: createAuthMiddleware(async (ctx) => {
        if (ctx.path !== '/sign-in/email') return
        const email = lockoutKey(ctx.body?.email)
        if (email && (await lockouts.isLocked(email, Date.now()))) throw lockedError()
      }),
      after: createAuthMiddleware(async (ctx) => {
        if (ctx.path === '/admin/set-user-password') {
          if (!isAPIError(ctx.context.returned) && typeof ctx.body?.userId === 'string') {
            await db.update(user).set({ mustChangePassword: true }).where(eq(user.id, ctx.body.userId))
          }
          return
        }
        if (ctx.path !== '/sign-in/email') return
        const email = lockoutKey(ctx.body?.email)
        if (!email) return
        const returned = ctx.context.returned
        if (isAPIError(returned)) {
          if (returned.statusCode === 401) await lockouts.recordFailure(email, Date.now())
          return
        }
        await lockouts.clear(email)
      }),
    },
    plugins: [
      admin({ schema: { user: { fields: { banned: 'disabled' } } } }),
      passkeyPlugin({
        rpID: config.appHostname,
        rpName: 'Airtrove',
        origin: config.appOrigin,
      }),
    ],
  })
}

function lockedError() {
  return new APIError('TOO_MANY_REQUESTS', {
    code: 'ACCOUNT_LOCKED',
    message: 'Too many failed attempts. Try again in 5 minutes.',
  })
}

function lockoutKey(email: unknown): string | null {
  return typeof email === 'string' && email.trim() ? email.trim().toLowerCase() : null
}

function createLockouts(db: Db) {
  return {
    async isLocked(email: string, now: number) {
      const rows = await db
        .select({ lockedUntil: signInLockouts.lockedUntil })
        .from(signInLockouts)
        .where(and(eq(signInLockouts.email, email), isNull(signInLockouts.deletedAt)))
      const lockedUntil = rows[0]?.lockedUntil
      return Boolean(lockedUntil && lockedUntil.getTime() > now)
    },

    async recordFailure(email: string, now: number) {
      const rows = await db
        .insert(signInLockouts)
        .values({ email, failures: 1, createdAt: new Date(now), updatedAt: new Date(now) })
        .onConflictDoUpdate({
          target: signInLockouts.email,
          set: {
            failures: sql`CASE WHEN ${signInLockouts.deletedAt} IS NULL THEN ${signInLockouts.failures} + 1 ELSE 1 END`,
            lockedUntil: sql`CASE WHEN ${signInLockouts.deletedAt} IS NULL THEN ${signInLockouts.lockedUntil} ELSE NULL END`,
            createdAt: sql`CASE WHEN ${signInLockouts.deletedAt} IS NULL THEN ${signInLockouts.createdAt} ELSE ${now} END`,
            updatedAt: new Date(now),
            deletedAt: null,
          },
        })
        .returning({ failures: signInLockouts.failures })
      if ((rows[0]?.failures ?? 0) < LOCKOUT_FAILURES) return
      await db
        .update(signInLockouts)
        .set({ failures: 0, lockedUntil: new Date(now + LOCKOUT_MS), updatedAt: new Date(now) })
        .where(eq(signInLockouts.email, email))
    },

    async clear(email: string) {
      const now = new Date()
      await db
        .update(signInLockouts)
        .set({ updatedAt: now, deletedAt: now })
        .where(and(eq(signInLockouts.email, email), isNull(signInLockouts.deletedAt)))
    },
  }
}

function resetPasswordMail(url: string) {
  return {
    subject: '重置你的 Airtrove 密码 / Reset your Airtrove password',
    text: [
      '有人请求重置你在 Airtrove 的密码。打开下面的链接设置新密码，链接 30 分钟内有效：',
      url,
      '如果不是你本人操作，忽略这封邮件即可。',
      '',
      'Someone asked to reset your Airtrove password. Open the link below to choose a new one. It works for 30 minutes:',
      url,
      'If this was not you, ignore this email.',
    ].join('\n'),
  }
}

function toUser(row: {
  id: string
  name: string
  email: string
  image?: string | null
  role?: string | null
  mustChangePassword?: boolean | null
}): AuthenticatedUser {
  return {
    id: row.id,
    name: row.name,
    email: row.email,
    image: row.image ?? null,
    role: row.role === 'admin' ? 'admin' : 'user',
    mustChangePassword: Boolean(row.mustChangePassword),
  }
}
