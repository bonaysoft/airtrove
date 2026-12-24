import type {
  InboxPage,
  MemberNotificationInput,
  MemberNotificationSettings,
  NotificationChannel,
  NotificationChannelInput,
  NotificationEvent,
  NotificationLanguage,
  NotificationRoutes,
  NotificationTest,
  NotificationWebhookSecret,
} from '@shared/types/notifications'
import { apiRequest, jsonBody, mergePatch, query } from './client'

export async function listNotificationChannels() {
  return apiRequest<{ items: NotificationChannel[] }>(
    '/api/notifications/channels',
    'Failed to load notification channels.',
  )
}

export async function createNotificationChannel(input: NotificationChannelInput) {
  return apiRequest<NotificationChannel>('/api/notifications/channels', 'Failed to add the channel.', jsonBody(input))
}

export async function updateNotificationChannel(id: string, patch: Partial<Omit<NotificationChannelInput, 'kind'>>) {
  return apiRequest<NotificationChannel>(`/api/notifications/channels/${id}`, 'Failed to save the channel.', {
    ...mergePatch(patch),
  })
}

export async function deleteNotificationChannel(id: string) {
  return apiRequest<void>(`/api/notifications/channels/${id}`, 'Failed to remove the channel.', { method: 'DELETE' })
}

export async function testNotificationChannel(id: string) {
  return apiRequest<NotificationTest>(`/api/notifications/channels/${id}/tests`, 'Failed to send a test.', {
    method: 'POST',
  })
}

export async function getNotificationRoutes() {
  return apiRequest<NotificationRoutes>('/api/notifications/routes', 'Failed to load the notification matrix.')
}

export async function setNotificationRoute(event: NotificationEvent, target: string, enabled: boolean) {
  return apiRequest<NotificationRoutes>(`/api/notifications/routes/${event}/${target}`, 'Failed to save.', {
    method: 'PUT',
    body: JSON.stringify({ enabled }),
  })
}

export async function getMemberNotifications() {
  return apiRequest<MemberNotificationSettings>('/api/account/notification-channel', 'Failed to load notifications.')
}

export async function setMemberNotifications(input: MemberNotificationInput) {
  return apiRequest<MemberNotificationSettings>('/api/account/notification-channel', 'Failed to save notifications.', {
    method: 'PUT',
    body: JSON.stringify(input),
  })
}

export async function deleteMemberNotifications() {
  return apiRequest<void>('/api/account/notification-channel', 'Failed to unbind the channel.', { method: 'DELETE' })
}

export async function testMemberNotifications() {
  return apiRequest<NotificationTest>('/api/account/notification-channel/tests', 'Failed to send a test.', {
    method: 'POST',
  })
}

export async function getNotificationWebhookSecret(id: string) {
  return apiRequest<NotificationWebhookSecret>(
    `/api/notifications/channels/${id}/webhook-secret`,
    'Failed to load the signing secret.',
  )
}

export async function getMemberNotificationWebhookSecret() {
  return apiRequest<NotificationWebhookSecret>(
    '/api/account/notification-channel/webhook-secret',
    'Failed to load the signing secret.',
  )
}

export async function listInboxMessages(input: { page: number; language: NotificationLanguage }) {
  return apiRequest<InboxPage>(
    `/api/account/inbox/messages${query({ page: input.page, language: input.language })}`,
    'Failed to load your messages.',
  )
}

export async function markInboxMessageRead(id: string) {
  return apiRequest<void>(`/api/account/inbox/messages/${id}`, 'Failed to mark the message read.', {
    ...mergePatch({ read: true }),
  })
}

export async function markInboxRead() {
  return apiRequest<void>('/api/account/inbox/read-marker', 'Failed to mark your messages read.', { method: 'PUT' })
}
