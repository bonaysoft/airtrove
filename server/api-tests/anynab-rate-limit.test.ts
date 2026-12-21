import { env } from 'cloudflare:test'
import { createDeps } from '@server/composition'
import { checkIndexerHealth, searchIndexers } from '@server/modules/acquisition/usecases/indexers'
import { answerAnynab } from '@server/test-support/anynab-addon'
import { afterEach, expect, it, vi } from 'vitest'

let hosts = 0

function makeDeps() {
  return createDeps({ ...env, JOBS: { send: async () => undefined } } as never)
}

async function addIndexer(deps: ReturnType<typeof makeDeps>) {
  return deps.indexersRepo.create({
    kind: 'anynab',
    endpoint: `https://rate-limit-${++hosts}.test/anynab`,
    credentials: {},
    options: {},
    enabled: true,
  })
}

function stubAddon(endpoint: string, answer: () => Response) {
  const origin = new URL(endpoint).origin
  vi.stubGlobal('fetch', async (input: RequestInfo | URL) => {
    const url = new URL(input instanceof Request ? input.url : String(input))
    if (url.origin !== origin) return new Response(null, { status: 404 })
    if (url.pathname === '/anynab/manifest') return answerAnynab(url)!
    if (url.pathname === '/anynab/releases') return answer()
    return new Response(null, { status: 404 })
  })
}

async function searchAfterBusy(header?: string, status = 429) {
  const deps = makeDeps()
  const row = await addIndexer(deps)
  stubAddon(
    row.config.endpoint,
    () =>
      new Response('{}', {
        status,
        ...(header === undefined ? {} : { headers: { 'Retry-After': header } }),
      }),
  )
  const before = Date.now()
  await expect(searchIndexers(deps, { query: 'Dune', intent: { kind: 'movie', title: 'Dune' } })).rejects.toThrow()
  const after = Date.now()
  const stored = (await deps.indexersRepo.get(row.id))!
  return { stored, before, after }
}

afterEach(async () => {
  vi.unstubAllGlobals()
  await env.DB.prepare('DELETE FROM indexers').run()
})

it('sets the retry time from Retry-After seconds [spec: indexing/anynab/retry-after-honoured]', async () => {
  const { stored, before, after } = await searchAfterBusy('45')
  expect(stored.recovery).toEqual({ failures: 1, retryAt: expect.any(Number) })
  expect(stored.recovery!.retryAt).toBeGreaterThanOrEqual(before + 45_000)
  expect(stored.recovery!.retryAt).toBeLessThanOrEqual(after + 45_000)
})

it('sets the retry time from an HTTP-date Retry-After [spec: indexing/anynab/retry-after-honoured]', async () => {
  const at = Math.floor((Date.now() + 120_000) / 1000) * 1000
  const { stored } = await searchAfterBusy(new Date(at).toUTCString())
  expect(Math.abs(stored.recovery!.retryAt - at)).toBeLessThanOrEqual(1000)
})

it('caps a Retry-After at the longest indexer cooldown [spec: indexing/anynab/retry-after-honoured]', async () => {
  const { stored, before, after } = await searchAfterBusy('999999')
  expect(stored.recovery!.retryAt).toBeGreaterThanOrEqual(before + 1_800_000)
  expect(stored.recovery!.retryAt).toBeLessThanOrEqual(after + 1_800_000)
})

it('keeps the usual cooldown when Retry-After is missing or unreadable [spec: indexing/anynab/retry-after-honoured]', async () => {
  for (const header of [undefined, 'later', '-5']) {
    const { stored } = await searchAfterBusy(header)
    expect(stored.recovery).toEqual({ failures: 1, retryAt: 0 })
  }
})

it('keeps the usual cooldown for another failure even when it names a wait [spec: indexing/anynab/retry-after-honoured]', async () => {
  const { stored } = await searchAfterBusy('45', 503)
  expect(stored.recovery).toEqual({ failures: 1, retryAt: 0 })
})

it('sets the retry time when the addon manifest is busy [spec: indexing/anynab/retry-after-honoured]', async () => {
  const deps = makeDeps()
  const row = await addIndexer(deps)
  vi.stubGlobal('fetch', async () => new Response('{}', { status: 429, headers: { 'Retry-After': '90' } }))
  const before = Date.now()
  await checkIndexerHealth(deps, row.id)
  const after = Date.now()
  const stored = (await deps.indexersRepo.get(row.id))!
  expect(stored.recovery!.failures).toBe(1)
  expect(stored.recovery!.retryAt).toBeGreaterThanOrEqual(before + 90_000)
  expect(stored.recovery!.retryAt).toBeLessThanOrEqual(after + 90_000)
})
