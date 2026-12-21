import { env } from 'cloudflare:test'
import { createDeps } from '@server/composition'
import { expect, it } from 'vitest'
import { requestedItemId } from './request-rows'

it('keeps a member’s request readable when it is described between the asked and described reads [guard: request-list-consistency]', async () => {
  const userId = crypto.randomUUID()
  const now = Date.now()
  await env.DB.prepare('INSERT INTO users (id, name, role, disabled, created_at, updated_at) VALUES (?, ?, ?, 0, ?, ?)')
    .bind(userId, 'List Tester', 'admin', now, now)
    .run()
  const mediaKey = 'tmdb:movie:9030'
  const itemId = await requestedItemId(mediaKey, 'Film 9030')
  const requestId = crypto.randomUUID()

  let armed = false
  let requestsReads = 0
  let described = false
  const proxyDb = new Proxy(env.DB, {
    get(target, prop) {
      if (prop === 'prepare') {
        return (sql: string) => {
          const statement = target.prepare(sql)
          const wrap = (bound: D1PreparedStatement) =>
            new Proxy(bound, {
              get(boundTarget, boundProp) {
                const value = Reflect.get(boundTarget, boundProp, boundTarget)
                if (
                  typeof value === 'function' &&
                  (boundProp === 'all' || boundProp === 'raw' || boundProp === 'first')
                ) {
                  return async (...args: unknown[]) => {
                    const result = await value.apply(boundTarget, args)
                    if (
                      armed &&
                      !described &&
                      /^\s*select\b/i.test(sql) &&
                      /from\s+"?requests"?/i.test(sql) &&
                      !/from\s+"?requests"?\s+(join|left)/i.test(sql)
                    ) {
                      requestsReads += 1
                      if (requestsReads === 1) {
                        described = true
                        await env.DB.prepare('UPDATE requests SET item_id = ? WHERE id = ?')
                          .bind(itemId, requestId)
                          .run()
                      }
                    }
                    return result
                  }
                }
                return typeof value === 'function' ? value.bind(boundTarget) : value
              },
            })
          return new Proxy(statement, {
            get(stmtTarget, stmtProp) {
              if (stmtProp === 'bind') {
                return (...params: unknown[]) => wrap(statement.bind(...params))
              }
              const value = Reflect.get(stmtTarget, stmtProp, stmtTarget)
              return typeof value === 'function' ? value.bind(stmtTarget) : value
            },
          })
        }
      }
      const value = Reflect.get(target, prop, target)
      return typeof value === 'function' ? value.bind(target) : value
    },
  })

  const deps = createDeps({ ...env, DB: proxyDb } as never)
  await deps.requestsRepo.create({
    id: requestId,
    requestedByUserId: userId,
    asked: {
      workKey: 'Movie:tmdb-movie:9030',
      mediaKey,
      seasonNumber: null,
      bookFormat: null,
      markOnDescribe: false,
    },
    createdAt: now,
    status: 'approved',
    subscriptionId: null,
  })

  armed = true
  requestsReads = 0
  const found = await deps.requestsRepo.listForRequester(userId, [mediaKey])
  expect(described).toBe(true)
  expect(found.map((request) => request.id)).toEqual([requestId])
})
