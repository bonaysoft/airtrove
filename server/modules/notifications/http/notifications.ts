import { zValidator } from '@hono/zod-validator'
import {
  boundedCollection,
  pageQuery,
  pageResponse,
  pageWindow,
  problem,
  type RouteEnv,
  requireMergePatch,
} from '@server/kernel/http'
import { assertWithinLimit } from '@server/modules/platform'
import {
  MEMBER_NOTIFICATION_EVENTS,
  NOTIFICATION_CHANNEL_KINDS,
  NOTIFICATION_EVENTS,
  NOTIFICATION_LANGUAGES,
} from '@shared/types/notifications'
import { type Context, Hono } from 'hono'
import { z } from 'zod'
import { listInbox, markInboxMessageRead, markInboxRead } from '../usecases/inbox'
import {
  countedNotificationChannels,
  createNotificationChannel,
  deleteMemberNotifications,
  deleteNotificationChannel,
  getMemberNotifications,
  getNotificationChannel,
  getNotificationRoutes,
  getNotificationTest,
  listNotificationChannels,
  NotificationConfigError,
  type NotificationTestDeps,
  revealMemberWebhookSecret,
  revealNotificationWebhookSecret,
  setMemberNotifications,
  setNotificationRoute,
  testMemberNotifications,
  testNotificationChannel,
  updateNotificationChannel,
} from '../usecases/notifications'

type NotificationsEnv = RouteEnv<NotificationTestDeps>

const field = z.string().trim().max(2000).optional()
const config = z
  .object({
    botToken: field,
    chatId: field,
    serverUrl: field,
    deviceKey: field,
    url: field,
    email: field,
    topic: field,
    token: field,
    secret: field,
  })
  .strict()

const channelInput = z
  .object({
    kind: z.enum(NOTIFICATION_CHANNEL_KINDS),
    label: z.string().trim().min(1).max(80),
    config,
    language: z.enum(NOTIFICATION_LANGUAGES),
  })
  .strict()

const channelPatch = z
  .object({
    label: z.string().trim().min(1).max(80).optional(),
    config: config.optional(),
    language: z.enum(NOTIFICATION_LANGUAGES).optional(),
  })
  .strict()
  .refine((value) => Object.keys(value).length > 0)

const memberInput = z
  .object({
    kind: z.enum(NOTIFICATION_CHANNEL_KINDS),
    config,
    language: z.enum(NOTIFICATION_LANGUAGES),
    events: z.array(z.enum(MEMBER_NOTIFICATION_EVENTS)).max(MEMBER_NOTIFICATION_EVENTS.length),
  })
  .strict()

const inboxQuery = pageQuery({ maxPageSize: 50 }).extend({ language: z.enum(NOTIFICATION_LANGUAGES).default('zh') })
const messageParams = z.object({ messageId: z.string().min(1).max(64) })

const channelParams = z.object({ channelId: z.string().min(1).max(64) })
const testParams = channelParams.extend({ testId: z.string().min(1).max(64) })
const routeParams = z.object({ event: z.enum(NOTIFICATION_EVENTS), target: z.string().min(1).max(64) })

function invalidConfig(c: Context<NotificationsEnv>, error: unknown) {
  if (error instanceof NotificationConfigError) {
    return problem(c, 400, 'invalid-notification-channel', 'The channel settings are incomplete', error.message)
  }
  throw error
}

export const notificationRoutes = new Hono<NotificationsEnv>()

notificationRoutes.post('/notification-channels', async (c, next) => {
  const deps = c.get('deps')
  await assertWithinLimit(deps, 'notificationChannels', async () => (await countedNotificationChannels(deps)).length)
  await next()
})

notificationRoutes.get('/notification-channels', async (c) => {
  c.header('Cache-Control', 'private, no-store')
  return c.json(boundedCollection(await listNotificationChannels(c.get('deps'))))
})

notificationRoutes.post('/notification-channels', zValidator('json', channelInput), async (c) => {
  try {
    const channel = await createNotificationChannel(c.get('deps'), c.req.valid('json'))
    c.header('Location', new URL(`/api/notification-channels/${channel.id}`, c.req.url).toString())
    return c.json(channel, 201)
  } catch (error) {
    return invalidConfig(c, error)
  }
})

notificationRoutes.patch(
  '/notification-channels/:channelId',
  zValidator('param', channelParams),
  zValidator('json', channelPatch),
  async (c) => {
    const unsupported = requireMergePatch(c)
    if (unsupported) return unsupported
    try {
      return c.json(await updateNotificationChannel(c.get('deps'), c.req.valid('param').channelId, c.req.valid('json')))
    } catch (error) {
      return invalidConfig(c, error)
    }
  },
)

notificationRoutes.delete('/notification-channels/:channelId', zValidator('param', channelParams), async (c) => {
  await deleteNotificationChannel(c.get('deps'), c.req.valid('param').channelId)
  return c.body(null, 204)
})

notificationRoutes.get('/notification-channels/:channelId', zValidator('param', channelParams), async (c) => {
  c.header('Cache-Control', 'private, no-store')
  return c.json(await getNotificationChannel(c.get('deps'), c.req.valid('param').channelId))
})

notificationRoutes.post('/notification-channels/:channelId/tests', zValidator('param', channelParams), async (c) => {
  const { channelId } = c.req.valid('param')
  const test = await testNotificationChannel(c.get('deps'), channelId)
  c.header('Location', new URL(`/api/notification-channels/${channelId}/tests/${test.id}`, c.req.url).toString())
  return c.json(test, 201)
})

notificationRoutes.get(
  '/notification-channels/:channelId/tests/:testId',
  zValidator('param', testParams),
  async (c) => {
    const { channelId, testId } = c.req.valid('param')
    const test = await getNotificationTest(c.get('deps'), { channelId }, testId)
    if (!test) return problem(c, 404, 'not-found', 'Notification test not found')
    c.header('Cache-Control', 'private, no-store')
    return c.json(test)
  },
)

notificationRoutes.get(
  '/notification-channels/:channelId/webhook-secret',
  zValidator('param', channelParams),
  async (c) => {
    c.header('Cache-Control', 'private, no-store')
    return c.json(await revealNotificationWebhookSecret(c.get('deps'), c.req.valid('param').channelId))
  },
)

notificationRoutes.get('/notification-routes', async (c) => {
  c.header('Cache-Control', 'private, no-store')
  return c.json(await getNotificationRoutes(c.get('deps')))
})

notificationRoutes.put(
  '/notification-routes/:event/:target',
  zValidator('param', routeParams),
  zValidator('json', z.object({ enabled: z.boolean() }).strict()),
  async (c) => {
    const { event, target } = c.req.valid('param')
    return c.json(await setNotificationRoute(c.get('deps'), event, target, c.req.valid('json').enabled))
  },
)

notificationRoutes.get('/account/notification-channel', async (c) => {
  c.header('Cache-Control', 'private, no-store')
  return c.json(await getMemberNotifications(c.get('deps'), c.get('principal').userId))
})

notificationRoutes.put('/account/notification-channel', zValidator('json', memberInput), async (c) => {
  try {
    return c.json(await setMemberNotifications(c.get('deps'), c.get('principal').userId, c.req.valid('json')))
  } catch (error) {
    return invalidConfig(c, error)
  }
})

notificationRoutes.delete('/account/notification-channel', async (c) => {
  await deleteMemberNotifications(c.get('deps'), c.get('principal').userId)
  return c.body(null, 204)
})

notificationRoutes.post('/account/notification-channel/tests', async (c) => {
  const test = await testMemberNotifications(c.get('deps'), c.get('principal').userId)
  c.header('Location', new URL(`/api/account/notification-channel/tests/${test.id}`, c.req.url).toString())
  return c.json(test, 201)
})

notificationRoutes.get(
  '/account/notification-channel/tests/:testId',
  zValidator('param', testParams.pick({ testId: true })),
  async (c) => {
    const test = await getNotificationTest(
      c.get('deps'),
      { userId: c.get('principal').userId },
      c.req.valid('param').testId,
    )
    if (!test) return problem(c, 404, 'not-found', 'Notification test not found')
    c.header('Cache-Control', 'private, no-store')
    return c.json(test)
  },
)

notificationRoutes.get('/account/notification-channel/webhook-secret', async (c) => {
  c.header('Cache-Control', 'private, no-store')
  return c.json(await revealMemberWebhookSecret(c.get('deps'), c.get('principal').userId))
})

notificationRoutes.get('/account/inbox/messages', zValidator('query', inboxQuery), async (c) => {
  c.header('Cache-Control', 'private, no-store')
  const { language, ...page } = c.req.valid('query')
  const result = await listInbox(c.get('deps'), c.get('principal').userId, pageWindow(page), language)
  return pageResponse(c, page, result.items, result.total, { unreadCount: result.unreadCount })
})

notificationRoutes.patch(
  '/account/inbox/messages/:messageId',
  zValidator('param', messageParams),
  zValidator('json', z.object({ read: z.literal(true) }).strict()),
  async (c) => {
    const unsupported = requireMergePatch(c)
    if (unsupported) return unsupported
    await markInboxMessageRead(c.get('deps'), c.get('principal').userId, c.req.valid('param').messageId)
    return c.body(null, 204)
  },
)

notificationRoutes.put('/account/inbox/read-marker', async (c) => {
  await markInboxRead(c.get('deps'), c.get('principal').userId)
  return c.body(null, 204)
})
