import type { BrowserContext, Page } from '@playwright/test'
import { fakeCloudListeners } from '../scripts/fake-cloud/server'
import { E2E_ADMIN } from './support/auth'
import { completeOnboarding, expect, test } from './support/test'

test.use({ freshInstance: true })

const MEMBER = { name: 'Mama', email: 'mama@e2e.test', password: 'mama-own-password' }

test.beforeEach(async ({ page }) => {
  await page.addInitScript(() => window.localStorage.setItem('language', 'en-US'))
})

async function signInAsAdmin(page: Page, origin: string) {
  const session = await (await page.request.get('/auth/session')).json()
  const response = session.setupRequired
    ? await page.request.post('/auth/setup', { data: E2E_ADMIN, headers: { origin } })
    : await page.request.post('/auth/sign-in/email', {
        data: { email: E2E_ADMIN.email, password: E2E_ADMIN.password },
        headers: { origin },
      })
  expect(response.ok(), await response.text()).toBe(true)
}

async function signOut(page: Page, name: string) {
  await page.getByRole('button', { name }).first().click()
  // workaround: https://github.com/bonaysoft/airtrove/issues/1039
  await page.getByRole('menuitem', { name: 'Sign out' }).click({ scroll: 'none' })
  await expect(page).toHaveURL((url) => url.pathname === '/login')
}

async function signInWithPassword(page: Page, email: string, password: string) {
  await page.getByLabel('Email').fill(email)
  await page.getByLabel('Password', { exact: true }).fill(password)
  await page.getByRole('button', { name: 'Sign in', exact: true }).click()
}

async function addAuthenticator(page: Page, context: BrowserContext) {
  const authenticator = await context.newCDPSession(page)
  await authenticator.send('WebAuthn.enable')
  await authenticator.send('WebAuthn.addVirtualAuthenticator', {
    options: {
      protocol: 'ctap2',
      transport: 'internal',
      hasResidentKey: true,
      hasUserVerification: true,
      isUserVerified: true,
      automaticPresenceSimulation: true,
    },
  })
}

test('a fresh instance opens on creating its administrator, and the new session outlives a reload [spec: auth/first-run-setup, auth/session-persists]', async ({
  page,
  context,
}) => {
  await page.goto('/library')
  await expect(page.getByRole('heading', { name: 'Create the administrator account' })).toBeVisible()
  await page.getByLabel('Name').fill(E2E_ADMIN.name)
  await page.getByLabel('Email').fill(E2E_ADMIN.email)
  await page.getByLabel('Password', { exact: true }).fill(E2E_ADMIN.password)
  await page.getByRole('button', { name: 'Create and continue' }).click()
  await expect(page).toHaveURL((url) => url.pathname === '/onboarding')
  await expect(page.getByRole('heading', { name: 'Set up Airtrove' })).toBeVisible()
  const sessionCookie = (await context.cookies()).find((cookie) => cookie.name === '__Secure-app.session_token')
  expect(sessionCookie).toMatchObject({ httpOnly: true, secure: true, sameSite: 'Lax', path: '/' })

  await page.reload()
  await expect(page).toHaveURL((url) => url.pathname === '/onboarding')
  await expect(page.getByRole('heading', { name: 'Set up Airtrove' })).toBeVisible()
})

test.describe
  .serial('onboarding a new instance', () => {
    test('a new instance stays in onboarding until the indexer and the storage are configured, and opens without a downloader [spec: instance/onboarding-required-until-ready]', async ({
      page,
      stack,
    }) => {
      await signInAsAdmin(page, stack.origin)

      await page.goto('/films/discover')
      await expect(page).toHaveURL((url) => url.pathname === '/onboarding')
      await expect(page.getByRole('button', { name: /^Downloader/ })).toBeDisabled()

      await page.getByRole('button', { name: 'Add indexer' }).click()
      await expect(page.getByText('1 indexer configured.')).toBeVisible()

      await page.goto('/admin')
      await expect(page).toHaveURL((url) => url.pathname === '/onboarding')

      const createdStorage = await page.request.post('/api/storages', {
        data: {
          name: 'First S3',
          kind: 's3',
          endpoint: `${stack.outsideOrigin}/s3`,
          bucket: 'media',
          region: 'us-east-1',
          prefix: 'library',
          forcePathStyle: true,
          isDefault: true,
          isEnabled: true,
          credentials: { accessKeyId: 'e2e-access', secretAccessKey: 'e2e-secret' },
        },
      })
      expect(createdStorage.status(), await createdStorage.text()).toBe(201)
      await page.reload()
      await expect(page.getByRole('heading', { name: 'Choose a downloader' })).toBeVisible()

      await page.getByRole('button', { name: 'Set up later' }).click()
      await expect(page.getByText('Your instance is ready')).toBeVisible()
      await page.getByRole('link', { name: 'Open Airtrove' }).click()
      await expect(page).toHaveURL((url) => url.pathname === '/')
    })

    test('connecting a cloud account on the downloader step finishes onboarding [spec: instance/onboarding-required-until-ready]', async ({
      page,
      stack,
    }) => {
      await signInAsAdmin(page, stack.origin)
      await page.goto('/onboarding')

      const fake = fakeCloudListeners(`http://localhost:${stack.cloud.port}`)
      const release = stack.cloud.lend(fake.request, fake.upgrade)
      try {
        await page.getByRole('button', { name: 'Connect cloud account' }).click()
        const userCode = await page.locator('output').first().textContent()
        expect(userCode).toBeTruthy()
        fake.cloud.approveClaim((userCode ?? '').trim(), { id: 'e2e_account', name: 'E2E Account' })
        await expect(page.getByText('Your instance is ready')).toBeVisible({ timeout: 15_000 })
      } finally {
        fake.close()
        await release()
      }

      await page.getByRole('link', { name: 'Overview' }).first().click()
      await expect(page).toHaveURL((url) => url.pathname === '/admin')
      await expect(
        page.getByRole('figure', { name: 'System architecture' }).getByRole('link', { name: /Users/ }),
      ).toBeVisible()
    })
  })

test('an administrator adds a passkey, signs out, is sent to sign in, and signs in with it [spec: auth/sign-in-passkey, auth/sign-out, auth/login-redirect]', async ({
  page,
  context,
  stack,
}) => {
  await addAuthenticator(page, context)
  await signInAsAdmin(page, stack.origin)
  await completeOnboarding(page.request, stack.cloud, stack.outsideOrigin)
  await page.goto('/settings')
  await page.getByRole('button', { name: 'Add', exact: true }).click()
  await expect(page.getByText('Passkey added')).toBeVisible()
  await expect(page.getByText(/^Added \d{4}-\d{2}-\d{2}$/)).toBeVisible()

  await signOut(page, E2E_ADMIN.name)
  await page.goto('/library')
  await expect(page).toHaveURL((url) => url.pathname === '/login')

  await signInWithPassword(page, E2E_ADMIN.email, 'not-the-password')
  await expect(page.getByText('The email or password is incorrect.')).toBeVisible()
  await page.getByRole('button', { name: 'Sign in with a passkey' }).click()
  await expect(page).toHaveURL((url) => url.pathname === '/films/saved')
})

test('an administrator adds a member, who replaces the initial password at first sign-in and signs in with their own [spec: auth/add-member, auth/sign-in-password, languages/interface-after-initial-password]', async ({
  page,
  stack,
}) => {
  await signInAsAdmin(page, stack.origin)
  await completeOnboarding(page.request, stack.cloud, stack.outsideOrigin)
  await page.goto('/admin/users')
  await page.getByRole('button', { name: 'Add member' }).click()
  const dialog = page.getByRole('dialog')
  await dialog.getByLabel('Name').fill(MEMBER.name)
  await dialog.getByLabel('Email').fill(MEMBER.email)
  const initialPassword = await dialog.getByLabel('Initial password').inputValue()
  await dialog.getByRole('button', { name: 'Create account' }).click()
  await expect(dialog.getByText(`${MEMBER.name} added`)).toBeVisible()
  await expect(dialog.getByText(/\/login$/)).toBeVisible()
  await dialog.getByRole('button', { name: 'Done' }).click()
  await expect(page.getByText(/Waiting for first sign-in/)).toBeVisible()
  await page
    .getByRole('region', { name: 'Users' })
    .getByRole('button', { name: new RegExp(MEMBER.name) })
    .click()
  const details = page.getByRole('complementary', { name: MEMBER.name })
  await expect(details.getByRole('switch', { name: 'Auto-approve' })).toHaveAttribute('aria-checked', 'true')
  await expect(details.getByText('Weekly quota')).toBeVisible()
  await expect(details.getByRole('button', { name: 'Administrator' })).toBeVisible()

  await signOut(page, E2E_ADMIN.name)
  await page.getByRole('radio', { name: '中文' }).press('Space')
  const languageWrites: string[] = []
  page.on('request', (request) => {
    if (new URL(request.url()).pathname === '/api/account/interface-language' && request.method() === 'PUT') {
      languageWrites.push(request.postDataJSON().language)
    }
  })
  await page.getByLabel('邮箱').fill(MEMBER.email)
  await page.getByLabel('密码', { exact: true }).fill(initialPassword)
  await page.getByRole('button', { name: '登录', exact: true }).click()
  await expect(page.getByRole('heading', { name: '换一个你自己的密码' })).toBeVisible()
  await page.getByLabel('新密码').fill(initialPassword)
  await page.getByRole('button', { name: '保存并继续' }).click()
  await expect(page.getByText('不能和初始密码相同')).toBeVisible()
  expect(languageWrites).toEqual([])
  await page.getByLabel('新密码').fill(MEMBER.password)
  const savedLanguage = page.waitForResponse(
    (response) =>
      new URL(response.url()).pathname === '/api/account/interface-language' && response.request().method() === 'PUT',
  )
  await page.getByRole('button', { name: '保存并继续' }).click()
  expect((await savedLanguage).ok()).toBe(true)
  expect(languageWrites).toEqual(['zh-CN'])
  expect(await (await page.request.get('/auth/session')).json()).toMatchObject({
    user: { interfaceLanguage: 'zh-CN', mustChangePassword: false },
  })
  await expect(page.getByRole('heading', { name: '换一个你自己的密码' })).toHaveCount(0)
  await expect(page.getByRole('link', { name: '用户', exact: true })).toHaveCount(0)

  await page.getByRole('button', { name: MEMBER.name }).first().click()
  // workaround: https://github.com/bonaysoft/airtrove/issues/1039
  await page.getByRole('menuitem', { name: '退出登录' }).click({ scroll: 'none' })
  await expect(page).toHaveURL((url) => url.pathname === '/login')
  await signInWithPassword(page, MEMBER.email, MEMBER.password)
  await expect(page).not.toHaveURL(/\/login/)
  await expect(page.getByRole('button', { name: MEMBER.name }).first()).toBeVisible()
  await expect(page.locator('html')).toHaveAttribute('lang', 'zh-CN')
})
