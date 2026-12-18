import { zValidator } from '@hono/zod-validator'
import { type FulfilmentRules, fulfilmentRulesSchema } from '@shared/fulfilment-rules'
import type { Hono } from 'hono'
import { z } from 'zod'
import { getFulfilmentRules, saveFulfilmentRules } from '../usecases/request-fulfilment'
import { updateRequestPolicy } from '../usecases/request-policy'
import type { RequestsEnv } from './env'

const policyParamsSchema = z.object({ userId: z.string().trim().min(1).max(200) })
const policySchema = z.object({ autoApprove: z.boolean() }).strict()

export function registerFulfilmentRoutes(routes: Hono<RequestsEnv>) {
  routes.get('/fulfilment-rules', async (c) => c.json(await getFulfilmentRules(c.get('deps'))))

  routes.put('/fulfilment-rules', zValidator('json', fulfilmentRulesSchema), async (c) => {
    return c.json(await saveFulfilmentRules(c.get('deps'), c.req.valid('json') as FulfilmentRules))
  })

  routes.put(
    '/request-policies/:userId',
    zValidator('param', policyParamsSchema),
    zValidator('json', policySchema),
    async (c) => {
      const { userId } = c.req.valid('param')
      const { autoApprove } = await updateRequestPolicy(c.get('deps'), userId, c.req.valid('json'), Date.now())
      return c.json({ userId, autoApprove })
    },
  )
}
