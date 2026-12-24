import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { type APIRequestContext, test as base, expect, type WorkerInfo } from '@playwright/test'
import { fakeCloudListeners } from '../../scripts/fake-cloud/server'
import { E2E_ADMIN } from './auth'
import type { HeldPort } from './held-port'
import { STACK_HEALTH_TIMEOUT_MS, type Stack, startStack } from './stack'

export async function completeOnboarding(api: APIRequestContext, cloud: HeldPort, outsideOrigin: string) {
  const indexers = (await (await api.get('/api/indexers')).json()) as { items: Array<{ enabled: boolean }> }
  if (!indexers.items.some((item) => item.enabled)) {
    const added = await api.post('/api/indexers', {
      data: {
        kind: 'yts',
        endpoint: `${outsideOrigin}/e2e-onboarding-indexer`,
        enabled: true,
        priority: 99,
        credentials: {},
        options: {},
      },
    })
    expect(added.status(), await added.text()).toBe(201)
  }
  const onboarding = (await (await api.get('/api/onboarding')).json()) as {
    steps: { downloader: { done: boolean }; storage: { done: boolean } }
  }
  if (!onboarding.steps.downloader.done) {
    const fake = fakeCloudListeners(`http://localhost:${cloud.port}`)
    const release = cloud.lend(fake.request, fake.upgrade)
    try {
      const claim = await api.post('/api/license/claims')
      expect(claim.status(), await claim.text()).toBe(201)
      const { userCode } = (await claim.json()) as { userCode: string }
      fake.cloud.approveClaim(userCode, { id: 'e2e_account', name: 'E2E Account' })
      const synced = await api.post('/api/license/syncs')
      expect(synced.status(), await synced.text()).toBe(201)
      const { instanceId } = ((await synced.json()) as { license: { instanceId: string } }).license
      fake.cloud.grant(instanceId, ['pro'])
      const upgraded = await api.post('/api/license/syncs')
      expect(upgraded.status(), await upgraded.text()).toBe(201)
    } finally {
      fake.close()
      await release()
    }
  }
  if (!onboarding.steps.storage.done) {
    const createdStorage = await api.post('/api/storages', {
      data: {
        name: 'E2E Onboarding Storage',
        kind: 's3',
        endpoint: `${outsideOrigin}/e2e-onboarding-s3`,
        bucket: 'media',
        region: 'us-east-1',
        prefix: 'onboarding',
        forcePathStyle: true,
        isDefault: false,
        isEnabled: true,
        credentials: { accessKeyId: 'e2e-access', secretAccessKey: 'e2e-secret' },
      },
    })
    expect(createdStorage.status(), await createdStorage.text()).toBe(201)
  }
}

interface WorkerFixtures {
  freshInstance: boolean
  stack: Stack
  adminState: string | undefined
}

export function stackFixture() {
  // biome-ignore lint/correctness/noEmptyPattern: Playwright reads a fixture's dependencies from its first parameter
  return async ({}, use: (stack: Stack) => Promise<void>, workerInfo: WorkerInfo) => {
    const stack = await startStack(workerInfo.parallelIndex)
    try {
      await use(stack)
    } finally {
      await stack.stop()
    }
  }
}

const STACK_FIXTURE_TIMEOUT_MS = STACK_HEALTH_TIMEOUT_MS * 2

export const test = base.extend<object, WorkerFixtures>({
  freshInstance: [false, { scope: 'worker', option: true }],
  stack: [stackFixture(), { scope: 'worker', timeout: STACK_FIXTURE_TIMEOUT_MS }],
  adminState: [
    async ({ stack, freshInstance, playwright }, use) => {
      if (freshInstance) {
        await use(undefined)
        return
      }
      const api = await playwright.request.newContext({ baseURL: stack.origin })
      const created = await api.post('/auth/setup', { data: E2E_ADMIN, headers: { origin: stack.origin } })
      expect(created.status(), await created.text()).toBe(201)
      await completeOnboarding(api, stack.cloud, stack.outsideOrigin)
      const path = join(stack.dir, 'admin.json')
      const state = await api.storageState()
      await api.dispose()
      writeFileSync(
        path,
        JSON.stringify({
          cookies: state.cookies,
          origins: [{ origin: stack.origin, localStorage: [{ name: 'language', value: 'en-US' }] }],
        }),
      )
      await use(path)
    },
    { scope: 'worker' },
  ],
  baseURL: async ({ stack }, use) => use(stack.origin),
  storageState: async ({ adminState }, use) => use(adminState),
})

export { expect }
