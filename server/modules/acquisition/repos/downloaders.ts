import type { createDb } from '@server/db/client'
import { createFailureStreaks } from '@server/db/failure-streaks'
import {
  type Downloader,
  type DownloaderNode,
  downloaderJoinCodes,
  downloaderNodes,
  downloaders,
} from '@server/db/schema'
import { generateUuidV7 } from '@server/kernel/domain/uuidv7'
import type { SecretSealer } from '@server/modules/platform'
import { type DownloaderInput, HOSTED_DOWNLOADER_KIND, type NodePublicKey } from '@shared/types/acquisition'
import { and, desc, eq, exists, getTableColumns, gt, inArray, isNull, lt, or } from 'drizzle-orm'
import type { ConnectorHealthPatch, DownloaderNodeRecord, DownloaderRecord, DownloadersRepo } from '../ports'

type Db = ReturnType<typeof createDb>

const {
  endpoint: _endpoint,
  credentialsEncrypted: _credentialsEncrypted,
  ...downloaderColumns
} = getTableColumns(downloaders)
type DownloaderRow = Omit<Downloader, 'endpoint' | 'credentialsEncrypted'>

export function createDownloadersRepo(db: Db, sealer: SecretSealer): DownloadersRepo {
  function toRecord(row: DownloaderRow, nodes: DownloaderNodeRecord[]): DownloaderRecord {
    return {
      id: row.id,
      description: row.description,
      kind: row.kind,
      config: {
        options: JSON.parse(row.optionsJson) as Record<string, string>,
      },
      enabled: row.isEnabled,
      healthStatus: row.healthStatus,
      healthMessage: row.healthMessage,
      healthCheckedAt: isoOrNull(row.healthCheckedAt),
      node: nodes[0] ?? null,
      nodes,
      attachment:
        row.attachmentId && row.attachmentStatus
          ? {
              attachmentId: row.attachmentId,
              status: row.attachmentStatus,
              ...(row.attachmentError ? { error: row.attachmentError } : {}),
            }
          : null,
      createdAt: new Date(row.createdAt).toISOString(),
      updatedAt: new Date(row.updatedAt).toISOString(),
    }
  }

  async function withNodes(rows: DownloaderRow[]): Promise<DownloaderRecord[]> {
    if (rows.length === 0) return []
    const nodes = await db
      .select()
      .from(downloaderNodes)
      .where(
        and(
          inArray(
            downloaderNodes.downloaderId,
            rows.map((row) => row.id),
          ),
          isNull(downloaderNodes.deletedAt),
        ),
      )
      .orderBy(desc(downloaderNodes.lastSeenAt), desc(downloaderNodes.joinedAt), desc(downloaderNodes.id))
    return rows.map((row) => toRecord(row, nodes.filter((node) => node.downloaderId === row.id).map(toNodeRecord)))
  }

  async function one(rows: DownloaderRow[]): Promise<DownloaderRecord | null> {
    const [record] = await withNodes(rows.slice(0, 1))
    return record ?? null
  }

  async function byId(id: string) {
    return one(
      await db
        .select(downloaderColumns)
        .from(downloaders)
        .where(and(eq(downloaders.id, id), live()))
        .limit(1),
    )
  }

  return {
    ...createFailureStreaks(db, downloaders),
    async list() {
      return withNodes(
        await db
          .select(downloaderColumns)
          .from(downloaders)
          .where(live())
          .orderBy(downloaders.createdAt, downloaders.id),
      )
    },

    get: byId,

    async getEnabled(id) {
      return one(
        await db
          .select(downloaderColumns)
          .from(downloaders)
          .where(and(eq(downloaders.id, id), eq(downloaders.isEnabled, true), live()))
          .limit(1),
      )
    },

    async listEnabled() {
      return withNodes(
        await db
          .select(downloaderColumns)
          .from(downloaders)
          .where(and(eq(downloaders.isEnabled, true), live()))
          .orderBy(downloaders.createdAt, downloaders.id),
      )
    },

    async create(input) {
      const now = Date.now()
      const row: Downloader = {
        id: generateUuidV7(now),
        description: input.description || null,
        kind: input.kind,
        // workaround: https://github.com/bonaysoft/airtrove/issues/370
        endpoint: '',
        credentialsEncrypted: await sealer.seal({}),
        optionsJson: JSON.stringify(input.options),
        isEnabled: input.enabled,
        healthStatus: 'unknown',
        healthMessage: null,
        healthCheckedAt: null,
        failedCheckCount: 0,
        isFailureAlerted: false,
        attachmentId: null,
        attachmentStatus: null,
        attachmentError: null,
        createdAt: now,
        updatedAt: now,
        deletedAt: null,
      }

      await db.insert(downloaders).values(row)
      return toRecord(row, [])
    },

    async update(id, input: DownloaderInput, expectedUpdatedAt) {
      const updatedAt = nextUpdatedAt(expectedUpdatedAt)
      const rows = await db
        .update(downloaders)
        .set({
          description: input.description || null,
          kind: input.kind,
          optionsJson: JSON.stringify(input.options),
          isEnabled: input.enabled,
          updatedAt,
        })
        .where(and(eq(downloaders.id, id), eq(downloaders.updatedAt, Date.parse(expectedUpdatedAt)), live()))
        .returning(downloaderColumns)

      return one(rows)
    },

    async delete(id, expectedUpdatedAt) {
      const now = Date.now()
      const rows = await db
        .update(downloaders)
        .set({ deletedAt: now, updatedAt: now })
        .where(and(eq(downloaders.id, id), eq(downloaders.updatedAt, Date.parse(expectedUpdatedAt)), live()))
        .returning({ id: downloaders.id })
      if (rows.length === 0) return false
      await db.batch([
        db
          .update(downloaderNodes)
          .set({ deletedAt: now, updatedAt: now })
          .where(and(eq(downloaderNodes.downloaderId, id), isNull(downloaderNodes.deletedAt))),
        db
          .update(downloaderJoinCodes)
          .set({ revokedAt: now, updatedAt: now })
          .where(and(eq(downloaderJoinCodes.downloaderId, id), unusedCode())),
      ])
      return true
    },

    async recordNodePresence(id, presence) {
      const at = Date.parse(presence.at)
      const health = db
        .update(downloaders)
        .set({
          healthStatus: presence.online ? 'online' : 'offline',
          healthMessage: presence.online ? 'Agent connected.' : 'No agent connected.',
          healthCheckedAt: at,
        })
        .where(and(eq(downloaders.id, id), exists(liveNodesOf(db, id))))
      if (!presence.nodeId) {
        await health
        return
      }
      await db.batch([
        db
          .update(downloaderNodes)
          .set({
            lastSeenAt: at,
            ...(presence.agentVersion ? { agentVersion: presence.agentVersion } : {}),
            ...(presence.agentCommit ? { agentCommit: presence.agentCommit } : {}),
            ...(presence.platform ? { platform: presence.platform } : {}),
            ...(presence.capabilities ? { capabilitiesJson: JSON.stringify(presence.capabilities) } : {}),
            updatedAt: at,
          })
          .where(and(eq(downloaderNodes.id, presence.nodeId), eq(downloaderNodes.downloaderId, id))),
        health,
      ])
    },

    async setHealth(id, health: ConnectorHealthPatch) {
      const rows = await db
        .update(downloaders)
        .set({
          healthStatus: health.status,
          healthMessage: health.message,
          healthCheckedAt: Date.parse(health.checkedAt),
        })
        .where(
          and(
            eq(downloaders.id, id),
            live(),
            or(isNull(downloaders.healthCheckedAt), lt(downloaders.healthCheckedAt, Date.parse(health.checkedAt))),
          ),
        )
        .returning(downloaderColumns)
      if (rows[0]) return one(rows)
      return byId(id)
    },

    async issueJoinCode({ id, downloaderId, codeHash, expiresAt, now }) {
      await db.batch([
        db
          .update(downloaderJoinCodes)
          .set({ revokedAt: now, updatedAt: now })
          .where(and(eq(downloaderJoinCodes.downloaderId, downloaderId), unusedCode())),
        db.insert(downloaderJoinCodes).values({
          id,
          downloaderId,
          codeHash,
          expiresAt,
          usedAt: null,
          revokedAt: null,
          createdAt: now,
          updatedAt: now,
          deletedAt: null,
        }),
      ])
    },

    async findJoinCode(codeHash, now) {
      const rows = await db
        .select({ id: downloaderJoinCodes.id, downloaderId: downloaderJoinCodes.downloaderId })
        .from(downloaderJoinCodes)
        .where(and(eq(downloaderJoinCodes.codeHash, codeHash), usableCode(now)))
        .limit(1)
      return rows[0] ?? null
    },

    async getJoinCode(downloaderId, id) {
      const rows = await db
        .select({
          id: downloaderJoinCodes.id,
          expiresAt: downloaderJoinCodes.expiresAt,
          usedAt: downloaderJoinCodes.usedAt,
          revokedAt: downloaderJoinCodes.revokedAt,
        })
        .from(downloaderJoinCodes)
        .where(
          and(
            eq(downloaderJoinCodes.id, id),
            eq(downloaderJoinCodes.downloaderId, downloaderId),
            isNull(downloaderJoinCodes.deletedAt),
          ),
        )
        .limit(1)
      return rows[0] ?? null
    },

    async bindNode({ joinCodeId, downloaderId, node, replace, now }) {
      const consumed = await db
        .update(downloaderJoinCodes)
        .set({ usedAt: now, updatedAt: now })
        .where(
          and(
            eq(downloaderJoinCodes.id, joinCodeId),
            eq(downloaderJoinCodes.downloaderId, downloaderId),
            usableCode(now),
          ),
        )
        .returning({ id: downloaderJoinCodes.id })
      if (consumed.length === 0) return null
      await db.batch([
        db
          .update(downloaderNodes)
          .set({ deletedAt: now, updatedAt: now })
          .where(
            and(
              eq(downloaderNodes.downloaderId, downloaderId),
              isNull(downloaderNodes.deletedAt),
              replace ? undefined : eq(downloaderNodes.keyThumbprint, node.keyThumbprint),
            ),
          ),
        db.insert(downloaderNodes).values(nodeRow(downloaderId, node, now)),
        db
          .update(downloaders)
          .set({ updatedAt: Date.parse(node.joinedAt) })
          .where(eq(downloaders.id, downloaderId)),
      ])
      return byId(downloaderId)
    },

    async getHosted() {
      return one(await db.select(downloaderColumns).from(downloaders).where(hostedKind()).limit(1))
    },

    async ensureHosted({ description, now: at }) {
      const existing = await one(await db.select(downloaderColumns).from(downloaders).where(hostedKind()).limit(1))
      if (existing) return existing
      const now = Date.parse(at)
      await db
        .insert(downloaders)
        .values({
          id: generateUuidV7(now),
          description,
          kind: HOSTED_DOWNLOADER_KIND,
          // workaround: https://github.com/bonaysoft/airtrove/issues/370
          endpoint: '',
          credentialsEncrypted: await sealer.seal({}),
          optionsJson: '{}',
          isEnabled: true,
          healthStatus: 'unknown',
          createdAt: now,
          updatedAt: now,
        })
        .onConflictDoNothing()
      const hosted = await one(await db.select(downloaderColumns).from(downloaders).where(hostedKind()).limit(1))
      if (!hosted) throw new Error('The hosted downloader was not stored.')
      return hosted
    },

    async provisionHosted(id, attachment, now) {
      const rows = await db
        .update(downloaders)
        .set({
          isEnabled: true,
          attachmentId: attachment?.attachmentId ?? null,
          attachmentStatus: attachment?.status ?? null,
          attachmentError: attachment?.error ?? null,
          updatedAt: Date.parse(now),
        })
        .where(and(eq(downloaders.id, id), hostedKind()))
        .returning(downloaderColumns)
      return one(rows)
    },

    async revokeHosted(id, now) {
      const hosted = and(eq(downloaders.id, id), hostedKind())
      const [revoked] = await db.batch([
        db
          .update(downloaders)
          .set({
            isEnabled: false,
            attachmentId: null,
            attachmentStatus: null,
            attachmentError: null,
            updatedAt: now,
          })
          .where(hosted)
          .returning(downloaderColumns),
        db
          .update(downloaderJoinCodes)
          .set({ revokedAt: now, updatedAt: now })
          .where(and(eq(downloaderJoinCodes.downloaderId, id), unusedCode())),
        db
          .update(downloaderNodes)
          .set({ deletedAt: now, updatedAt: now })
          .where(
            and(
              eq(downloaderNodes.downloaderId, id),
              isNull(downloaderNodes.deletedAt),
              exists(db.select({ id: downloaders.id }).from(downloaders).where(hosted)),
            ),
          ),
      ])
      return one(revoked)
    },
  }
}

function liveNodesOf(db: Db, downloaderId: string) {
  return db
    .select({ id: downloaderNodes.id })
    .from(downloaderNodes)
    .where(and(eq(downloaderNodes.downloaderId, downloaderId), isNull(downloaderNodes.deletedAt)))
}

function nodeRow(downloaderId: string, node: DownloaderNodeRecord, now: number): DownloaderNode {
  return {
    id: node.id,
    downloaderId,
    publicKeyJson: JSON.stringify(node.publicKey),
    keyThumbprint: node.keyThumbprint,
    name: node.nodeName,
    agentVersion: node.agentVersion,
    agentCommit: node.agentCommit ?? null,
    platform: node.platform,
    capabilitiesJson: node.capabilities ? JSON.stringify(node.capabilities) : null,
    joinedAt: Date.parse(node.joinedAt),
    lastSeenAt: node.lastSeenAt ? Date.parse(node.lastSeenAt) : null,
    createdAt: now,
    updatedAt: now,
    deletedAt: null,
  }
}

function toNodeRecord(row: DownloaderNode): DownloaderNodeRecord {
  return {
    id: row.id,
    publicKey: JSON.parse(row.publicKeyJson) as NodePublicKey,
    keyThumbprint: row.keyThumbprint,
    nodeName: row.name,
    agentVersion: row.agentVersion,
    agentCommit: row.agentCommit,
    platform: row.platform,
    capabilities: row.capabilitiesJson === null ? null : (JSON.parse(row.capabilitiesJson) as string[]),
    joinedAt: new Date(row.joinedAt).toISOString(),
    lastSeenAt: row.lastSeenAt === null ? null : new Date(row.lastSeenAt).toISOString(),
  }
}

function unusedCode() {
  return and(
    isNull(downloaderJoinCodes.usedAt),
    isNull(downloaderJoinCodes.revokedAt),
    isNull(downloaderJoinCodes.deletedAt),
  )
}

function usableCode(now: number) {
  return and(unusedCode(), gt(downloaderJoinCodes.expiresAt, now))
}

function live() {
  return isNull(downloaders.deletedAt)
}

function hostedKind() {
  return and(eq(downloaders.kind, HOSTED_DOWNLOADER_KIND), live())
}

function nextUpdatedAt(expectedUpdatedAt: string) {
  return Math.max(Date.now(), Date.parse(expectedUpdatedAt) + 1)
}

function isoOrNull(value: number | null): string | null {
  return value === null ? null : new Date(value).toISOString()
}
