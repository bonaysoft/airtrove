import type { createDb } from '@server/db/client'
import { metadataSources } from '@server/db/schema'
import { generateUuidV7 } from '@server/kernel/domain/uuidv7'
import type { SecretSealer } from '@server/modules/platform'
import { STORED_METADATA_ADDON_IDS } from '@shared/metadata-sources'
import type { MediaSourceConnection, MediaSourceInput, MediaSourceKind, SubtitleSourceId } from '@shared/types/metadata'
import { and, asc, eq, isNotNull, isNull, lt, lte, ne, or, sql } from 'drizzle-orm'
import type {
  MediaSourceRecord,
  MediaSourcesRepo,
  MetadataAddonRecord,
  MetadataSettingsRepo,
  SubtitleSettingsRepo,
  SubtitleSourceCredentials,
  SubtitleSourceRecord,
} from '../ports'

type Db = ReturnType<typeof createDb>
type Row = typeof metadataSources.$inferSelect

const live = isNull(metadataSources.deletedAt)
const primary = and(eq(metadataSources.role, 'primary'), eq(metadataSources.provider, 'tmdb'), live)

export function createMetadataSourcesRepos(
  db: Db,
  sealer: SecretSealer,
): {
  mediaSourcesRepo: MediaSourcesRepo
  metadataSettingsRepo: MetadataSettingsRepo
  subtitleSettingsRepo: SubtitleSettingsRepo
} {
  return {
    mediaSourcesRepo: createMediaSourcesRepo(db, sealer),
    metadataSettingsRepo: createMetadataSettingsRepo(db, sealer),
    subtitleSettingsRepo: createSubtitleSettingsRepo(db, sealer),
  }
}

async function seal(sealer: SecretSealer, credentials: object | null): Promise<string | null> {
  return credentials && Object.keys(credentials).length > 0 ? sealer.seal(credentials) : null
}

async function open<T>(sealer: SecretSealer, envelope: string | null): Promise<T | null> {
  return envelope ? ((await sealer.open(envelope)) as T) : null
}

function createMediaSourcesRepo(db: Db, sealer: SecretSealer): MediaSourcesRepo {
  const toRecord = async (row: Row): Promise<MediaSourceRecord> => ({
    id: row.id,
    description: row.description,
    kind: row.provider as MediaSourceKind,
    credentials: (await open<Record<string, string>>(sealer, row.credentialsEncrypted)) ?? {},
    options: { ...row.options, connection: row.connection as MediaSourceConnection },
    enabled: row.isEnabled,
    healthStatus: row.healthStatus === 'quota' ? 'unknown' : row.healthStatus,
    healthMessage: row.healthMessage,
    healthCheckedAt: row.healthCheckedAt === null ? null : new Date(row.healthCheckedAt).toISOString(),
    createdAt: new Date(row.createdAt).toISOString(),
    updatedAt: new Date(row.updatedAt).toISOString(),
  })
  const one = async (rows: Row[]) => (rows[0] ? toRecord(rows[0]) : null)
  const values = async (input: MediaSourceInput) => {
    const { connection, mode: _mode, ...options } = input.options
    return {
      provider: input.kind,
      connection: connection as MediaSourceConnection,
      description: input.description || null,
      credentialsEncrypted: await seal(sealer, input.credentials),
      options,
      isEnabled: input.enabled,
    }
  }
  const byId = (id: string) => and(eq(metadataSources.id, id), primary)

  return {
    async list() {
      const rows = await db
        .select()
        .from(metadataSources)
        .where(primary)
        .orderBy(asc(metadataSources.createdAt), asc(metadataSources.id))
      return Promise.all(rows.map(toRecord))
    },

    async get(id) {
      return one(await db.select().from(metadataSources).where(byId(id)).limit(1))
    },

    async findEnabled(kind) {
      return one(
        await db
          .select()
          .from(metadataSources)
          .where(and(primary, eq(metadataSources.provider, kind), eq(metadataSources.isEnabled, true)))
          .orderBy(asc(metadataSources.createdAt), asc(metadataSources.id))
          .limit(1),
      )
    },

    async create(input) {
      const now = Date.now()
      const rows = await db
        .insert(metadataSources)
        .values({ id: generateUuidV7(now), role: 'primary', ...(await values(input)), createdAt: now, updatedAt: now })
        .returning()
      return toRecord(rows[0] as Row)
    },

    async update(id, input, expectedUpdatedAt) {
      const expected = Date.parse(expectedUpdatedAt)
      return one(
        await db
          .update(metadataSources)
          .set({ ...(await values(input)), updatedAt: Math.max(Date.now(), expected + 1) })
          .where(and(byId(id), eq(metadataSources.updatedAt, expected)))
          .returning(),
      )
    },

    async delete(id, expectedUpdatedAt) {
      const now = Date.now()
      const rows = await db
        .update(metadataSources)
        .set({ deletedAt: now, updatedAt: now })
        .where(and(byId(id), eq(metadataSources.updatedAt, Date.parse(expectedUpdatedAt))))
        .returning({ id: metadataSources.id })
      return rows.length > 0
    },

    async setHealth(id, health) {
      const checkedAt = Date.parse(health.checkedAt)
      const rows = await db
        .update(metadataSources)
        .set({ healthStatus: health.status, healthMessage: health.message, healthCheckedAt: checkedAt })
        .where(
          and(byId(id), or(isNull(metadataSources.healthCheckedAt), lt(metadataSources.healthCheckedAt, checkedAt))),
        )
        .returning()
      return rows[0] ? toRecord(rows[0]) : this.get(id)
    },
  }
}

function createMetadataSettingsRepo(db: Db, sealer: SecretSealer): MetadataSettingsRepo {
  return {
    async listAddons() {
      const rows = await db
        .select()
        .from(metadataSources)
        .where(and(eq(metadataSources.role, 'addon'), live))
      const stored = rows.flatMap((row) => {
        const id = STORED_METADATA_ADDON_IDS.find((candidate) => candidate === row.provider)
        return id ? [{ id, row }] : []
      })
      return Promise.all(
        stored.map(
          async ({ id, row }): Promise<MetadataAddonRecord> => ({
            id,
            enabled: row.isEnabled,
            apiKey: (await open<{ apiKey: string }>(sealer, row.credentialsEncrypted))?.apiKey ?? null,
            updatedAt: new Date(row.updatedAt).toISOString(),
          }),
        ),
      )
    },

    async saveAddon(id, input) {
      const provider = STORED_METADATA_ADDON_IDS.find((stored) => stored === id)
      if (!provider) throw new Error(`${id} keeps no settings.`)
      const now = Date.now()
      const values = {
        isEnabled: input.enabled,
        credentialsEncrypted: await seal(sealer, input.apiKey ? { apiKey: input.apiKey } : null),
        updatedAt: now,
      }
      await db
        .insert(metadataSources)
        .values({ id: generateUuidV7(now), provider, role: 'addon', options: {}, ...values, createdAt: now })
        .onConflictDoUpdate({
          target: [metadataSources.role, metadataSources.provider],
          targetWhere: singleLive,
          set: values,
        })
      return { id, ...input, updatedAt: new Date(now).toISOString() }
    },
  }
}

const singleLive = sql`${metadataSources.role} <> 'primary' AND ${metadataSources.deletedAt} IS NULL`

const SUBTITLE_STATUS = { online: 'ok', offline: 'error', quota: 'quota', unknown: null } as const
const HEALTH_STATUS = { ok: 'online', error: 'offline', quota: 'quota' } as const

function createSubtitleSettingsRepo(db: Db, sealer: SecretSealer): SubtitleSettingsRepo {
  const health = (status: Pick<SubtitleSourceRecord, 'status' | 'message' | 'resetAt'>) => ({
    healthStatus: status.status ? HEALTH_STATUS[status.status] : ('unknown' as const),
    healthMessage: status.message,
    healthRetryAt: status.resetAt === null ? null : Date.parse(status.resetAt),
  })

  return {
    async listSources() {
      const rows = await db
        .select()
        .from(metadataSources)
        .where(and(eq(metadataSources.role, 'subtitles'), live))
      return Promise.all(
        rows.map(
          async (row): Promise<SubtitleSourceRecord> => ({
            id: row.provider as SubtitleSourceId,
            enabled: row.isEnabled,
            credentials: await open<SubtitleSourceCredentials>(sealer, row.credentialsEncrypted),
            status: SUBTITLE_STATUS[row.healthStatus],
            message: row.healthMessage,
            resetAt: row.healthRetryAt === null ? null : new Date(row.healthRetryAt).toISOString(),
          }),
        ),
      )
    },

    async saveSource(record) {
      const now = Date.now()
      const values = {
        isEnabled: record.enabled,
        credentialsEncrypted: await seal(sealer, record.credentials),
        options: (record.credentials?.username ? { username: record.credentials.username } : {}) as Record<
          string,
          string
        >,
        ...health(record),
        healthCheckedAt: record.status ? now : null,
        updatedAt: now,
      }
      await db
        .insert(metadataSources)
        .values({ id: generateUuidV7(now), provider: record.id, role: 'subtitles', ...values, createdAt: now })
        .onConflictDoUpdate({
          target: [metadataSources.role, metadataSources.provider],
          targetWhere: singleLive,
          set: values,
        })
    },

    async setSourceStatus(id, status) {
      await db
        .update(metadataSources)
        .set({ ...health(status), healthCheckedAt: Date.now() })
        .where(and(eq(metadataSources.role, 'subtitles'), eq(metadataSources.provider, id), live))
    },
  }
}

export function availableSubtitleSources(db: Db, now: number) {
  return db
    .select({ id: metadataSources.id })
    .from(metadataSources)
    .where(
      and(
        live,
        eq(metadataSources.role, 'subtitles'),
        eq(metadataSources.isEnabled, true),
        isNotNull(metadataSources.credentialsEncrypted),
        or(
          ne(metadataSources.healthStatus, 'quota'),
          isNull(metadataSources.healthRetryAt),
          lte(metadataSources.healthRetryAt, now),
        ),
      ),
    )
    .limit(1)
}
