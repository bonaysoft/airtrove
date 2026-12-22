import { nameBasedId } from '@server/kernel/domain/name-based-id'
import type { PageOf, PageWindow } from '@server/kernel/domain/page-window'
import { generateUuidV7 } from '@server/kernel/domain/uuidv7'
import { ResourceNotFoundError } from '@server/kernel/errors'
import type { Identity } from '@server/modules/identity'
import { type LiveEventsGateway, publishLive } from '@server/modules/platform'
import type { InboxMessage, NotificationEvent, NotificationLanguage } from '@shared/types/notifications'
import {
  INBOX_KEEP,
  INBOX_RETENTION_MS,
  inboxLink,
  isMemberEvent,
  mergeEpisodes,
  NEW_EPISODE_WINDOW_MS,
  type NotificationPayload,
  renderNotification,
  tellsAdministrators,
} from '../domain/notifications'
import type { InboxMessageRecord, Notifications } from '../ports'

export type InboxDeps = Pick<Notifications, 'inboxRepo'> & {
  membersRepo?: Pick<Identity['membersRepo'], 'list'>
  liveEvents?: LiveEventsGateway
}

export interface InboxInput {
  event: NotificationEvent
  payload: NotificationPayload
  requesterId?: string | null
  groupKey?: string
  onceKey?: string
}

export async function tellInbox(deps: InboxDeps, input: InboxInput, now = Date.now()): Promise<void> {
  const repo = deps.inboxRepo
  if (!repo) return
  const recipients = new Map<string, boolean>()
  if (isMemberEvent(input.event) && input.requesterId) recipients.set(input.requesterId, false)
  if (tellsAdministrators(input.event) && deps.membersRepo) {
    for (const member of await deps.membersRepo.list()) {
      if (member.role === 'admin' && !recipients.has(member.id)) recipients.set(member.id, true)
    }
  }
  const told: string[] = []
  for (const [userId, admin] of recipients) {
    if (input.groupKey) {
      const waiting = await repo.findUnreadGroup(userId, input.groupKey, now - NEW_EPISODE_WINDOW_MS)
      if (waiting) {
        await repo.updatePayload(waiting.id, mergeEpisodes(waiting.payload, input.payload), now)
        told.push(userId)
        continue
      }
    }
    const added = await repo.add({
      id: input.onceKey ? await nameBasedId(`inbox\n${userId}`, input.onceKey) : generateUuidV7(now),
      userId,
      event: input.event,
      payload: input.payload,
      link: inboxLink(input.event, input.payload, admin),
      groupKey: input.groupKey ?? null,
      readAt: null,
      createdAt: now,
    })
    if (added) told.push(userId)
  }
  if (told.length > 0 && deps.liveEvents) {
    await publishLive(deps.liveEvents, { type: 'inbox.changed' }, { members: told }, now)
  }
}

export async function listInbox(
  deps: InboxDeps,
  userId: string,
  window: PageWindow,
  language: NotificationLanguage,
): Promise<PageOf<InboxMessage> & { unreadCount: number }> {
  const repo = deps.inboxRepo
  if (!repo) return { items: [], total: 0, unreadCount: 0 }
  const [rows, total, unreadCount] = await Promise.all([
    repo.list(userId, window),
    repo.count(userId),
    repo.countUnread(userId),
  ])
  return { items: rows.map((row) => toMessage(row, language)), total, unreadCount }
}

export async function markInboxMessageRead(deps: InboxDeps, userId: string, id: string, now = Date.now()) {
  if (!(await deps.inboxRepo?.markRead(userId, id, now))) throw new ResourceNotFoundError('Message not found.')
}

export async function markInboxRead(deps: InboxDeps, userId: string, now = Date.now()): Promise<void> {
  await deps.inboxRepo?.markAllRead(userId, now)
}

export async function purgeInbox(deps: InboxDeps, now = Date.now()): Promise<void> {
  await deps.inboxRepo?.purge(now - INBOX_RETENTION_MS, INBOX_KEEP)
}

function toMessage(record: InboxMessageRecord, language: NotificationLanguage): InboxMessage {
  const { title, text } = renderNotification(record.event, { ...record.payload, link: null }, language)
  return {
    id: record.id,
    event: record.event,
    title,
    text,
    link: record.link,
    read: record.readAt !== null,
    createdAt: new Date(record.createdAt).toISOString(),
  }
}
