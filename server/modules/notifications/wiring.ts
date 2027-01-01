import type { createDb } from '@server/db/client'
import type { Mailer } from '@server/modules/identity'
import { createNotifier } from './gateways/notifiers'
import type { NotificationQueue, Notifications } from './ports'
import { createInboxRepo } from './repos/inbox'
import { createNotificationsRepo } from './repos/notifications'

export { createNotificationsRepo } from './repos/notifications'

export function createNotifications(
  db: ReturnType<typeof createDb>,
  mailer: Mailer | undefined,
  notificationQueue: NotificationQueue,
): Notifications {
  return {
    notificationsRepo: createNotificationsRepo(db),
    inboxRepo: createInboxRepo(db),
    notifier: createNotifier(mailer),
    notificationQueue,
  }
}

export { dueNotifications } from './repos/notifications'
