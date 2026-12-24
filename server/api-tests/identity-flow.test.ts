import { env } from 'cloudflare:test'
import { app } from '@server/app'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { SESSION_COOKIE } from './sessions'

const ORIGIN = 'https://app.test'
const ADMIN = { name: 'Saltbo', email: 'admin@app.test', password: 'orbit-lamp-77' }
type TestEnv = typeof env

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

function request(path: string, init: RequestInit & { cookie?: string; env?: TestEnv } = {}) {
  const headers = new Headers(init.headers)
  if (init.body && !headers.has('content-type')) headers.set('content-type', 'application/json')
  if (init.cookie) headers.set('cookie', init.cookie)
  if (init.method === 'POST' && !headers.has('origin')) headers.set('origin', ORIGIN)
  return app.fetch(new Request(`${ORIGIN}${path}`, { ...init, headers, redirect: 'manual' }), init.env ?? env)
}

function post(path: string, body: unknown, init: { cookie?: string; env?: TestEnv } = {}) {
  return request(path, { ...init, method: 'POST', body: JSON.stringify(body) })
}

function sessionCookieFrom(response: Response): string {
  const cookie = response.headers.getSetCookie().find((value) => value.startsWith(`${SESSION_COOKIE}=`))
  if (!cookie) throw new Error(`No session cookie in ${response.status} response`)
  return cookie.split(';')[0]
}

async function session(cookie?: string, testEnv?: TestEnv) {
  return (await (await request('/auth/session', { cookie, env: testEnv })).json()) as {
    user: { id: string; role: string; mustChangePassword: boolean } | null
    setupRequired?: boolean
    passwordReset: 'email' | 'administrator'
  }
}

async function setUpAdmin(testEnv?: TestEnv) {
  const response = await post('/auth/setup', ADMIN, { env: testEnv })
  expect(response.status).toBe(201)
  const cookie = sessionCookieFrom(response)
  expect(response.headers.get('Location')).toBe(`${ORIGIN}/auth/session`)
  expect(await session(cookie, testEnv)).toMatchObject({ user: { role: 'admin' } })
  return cookie
}

function signIn(email: string, password: string, testEnv?: TestEnv) {
  return post('/auth/sign-in/email', { email, password }, { env: testEnv })
}

describe('first run', () => {
  it('creates the administrator on a fresh instance and signs them in', async () => {
    expect(await session()).toMatchObject({ user: null, setupRequired: true })

    const cookie = await setUpAdmin()

    expect(cookie).toMatch(new RegExp(`^${SESSION_COOKIE}=`))
    expect(await session(cookie)).toMatchObject({
      user: { role: 'admin', mustChangePassword: false },
    })
    expect(await session()).toMatchObject({ user: null, setupRequired: false })
  })

  it('refuses to create a second administrator [spec: auth/setup-once]', async () => {
    await setUpAdmin()

    const again = await post('/auth/setup', {
      name: 'Intruder',
      email: 'intruder@app.test',
      password: 'password-1',
    })

    expect(again.status).toBe(409)
    expect(again.headers.getSetCookie()).toEqual([])
    expect(await env.DB.prepare('SELECT COUNT(*) AS total FROM users').first()).toEqual({ total: 1 })
  })

  it('creates no account for a visitor who signs themselves up [spec: auth/no-self-registration]', async () => {
    await setUpAdmin()

    const signUp = await post('/auth/sign-up/email', {
      name: 'Visitor',
      email: 'visitor@app.test',
      password: 'password-1234',
    })

    expect(signUp.ok).toBe(false)
    expect(signUp.headers.getSetCookie()).toEqual([])
    expect(await env.DB.prepare('SELECT COUNT(*) AS total FROM users').first()).toEqual({ total: 1 })
  })

  it('rejects a setup request from another origin and a too-short password', async () => {
    expect(
      (
        await request('/auth/setup', {
          method: 'POST',
          body: JSON.stringify(ADMIN),
          headers: { origin: 'https://evil.test' },
        })
      ).status,
    ).toBe(403)
    expect((await post('/auth/setup', { ...ADMIN, password: 'short' })).status).toBe(422)
    expect(await session()).toMatchObject({ setupRequired: true })
  })
})

describe('password sign-in', () => {
  it('gives the same error for an unknown email and a wrong password [spec: auth/sign-in-error-is-generic]', async () => {
    await setUpAdmin()

    const unknown = await signIn('nobody@app.test', ADMIN.password)
    const wrong = await signIn(ADMIN.email, 'not-the-password')

    expect(unknown.status).toBe(401)
    expect(wrong.status).toBe(401)
    const [unknownBody, wrongBody] = [await unknown.json(), await wrong.json()] as Array<Record<string, unknown>>
    expect(unknownBody.code).toBe('INVALID_EMAIL_OR_PASSWORD')
    expect(wrongBody.code).toBe(unknownBody.code)
    expect(wrongBody.detail).toBe(unknownBody.detail)
  })

  it('locks an email for five minutes after five failures in a row [spec: auth/sign-in-lockout]', async () => {
    await setUpAdmin()
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(new Date('2026-12-02T10:00:00Z'))

    for (let attempt = 1; attempt <= 5; attempt += 1) {
      expect((await signIn(ADMIN.email, `wrong-password-${attempt}`)).status).toBe(401)
    }
    const sixth = await signIn(ADMIN.email, 'wrong-password-6')
    expect(sixth.status).toBe(429)
    expect(await sixth.json()).toMatchObject({ code: 'ACCOUNT_LOCKED' })

    vi.setSystemTime(new Date('2026-12-02T10:04:59Z'))
    const stillLocked = await signIn(ADMIN.email.toUpperCase(), ADMIN.password)
    expect(stillLocked.status).toBe(429)
    expect(stillLocked.headers.getSetCookie()).toEqual([])

    vi.setSystemTime(new Date('2026-12-02T10:05:01Z'))
    expect((await signIn(ADMIN.email, ADMIN.password)).status).toBe(200)
  })

  it('counts only consecutive failures', async () => {
    await setUpAdmin()
    for (let attempt = 1; attempt <= 4; attempt += 1) await signIn(ADMIN.email, `wrong-password-${attempt}`)
    expect((await signIn(ADMIN.email, ADMIN.password)).status).toBe(200)
    for (let attempt = 1; attempt <= 5; attempt += 1) {
      expect((await signIn(ADMIN.email, `wrong-password-${attempt}`)).status).toBe(401)
    }
    expect((await signIn(ADMIN.email, 'wrong-password-6')).status).toBe(429)
  })

  it('signs out by ending the session', async () => {
    await setUpAdmin()
    const cookie = sessionCookieFrom(await signIn(ADMIN.email, ADMIN.password))
    expect((await post('/auth/sign-out', {}, { cookie })).status).toBe(200)
    expect(await session(cookie)).toMatchObject({ user: null })
    expect((await request('/api/library-states', { cookie })).status).toBe(401)
  })
})

describe('password reset', () => {
  const sent: Array<{ to: string; text: string }> = []
  const mailEnv: TestEnv = {
    ...env,
    EMAIL: {
      async send(message: { from: { email: string }; to: string; text: string }) {
        expect(message.from.email).toBe('no-reply@app.test')
        sent.push({ to: message.to, text: message.text })
        return { messageId: 'message-1' }
      },
    } as unknown as SendEmail,
    settings: { ...env.settings, mailFrom: 'no-reply@app.test' },
  }

  function captureMail() {
    sent.length = 0
    return sent
  }

  async function mailedToken(sent: Array<{ text: string }>) {
    const link = sent.at(-1)?.text.match(/https:\/\/\S+/)?.[0]
    expect(link).toBeDefined()
    const opened = await request(new URL(link as string).pathname + new URL(link as string).search, { env: mailEnv })
    expect(opened.status).toBe(302)
    const target = new URL(opened.headers.get('location') ?? '', ORIGIN)
    expect(target.pathname).toBe('/reset-password')
    return target.searchParams.get('token') as string
  }

  it('mails a link that sets a new password within 30 minutes and not after [spec: auth/password-reset-mail]', async () => {
    const sent = captureMail()
    await setUpAdmin(mailEnv)
    expect(await session(undefined, mailEnv)).toMatchObject({ passwordReset: 'email' })
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(new Date('2026-12-02T10:00:00Z'))

    const asked = await post(
      '/auth/request-password-reset',
      { email: ADMIN.email, redirectTo: '/reset-password' },
      { env: mailEnv },
    )
    expect(asked.status).toBe(200)
    expect(sent).toHaveLength(1)
    expect(sent[0].to).toBe(ADMIN.email)
    expect(sent[0].text).toContain('30')
    const token = await mailedToken(sent)

    vi.setSystemTime(new Date('2026-12-02T10:29:00Z'))
    expect(
      (await post('/auth/reset-password', { token, newPassword: 'brand-new-pass' }, { env: mailEnv })).status,
    ).toBe(200)
    expect((await signIn(ADMIN.email, ADMIN.password, mailEnv)).status).toBe(401)
    expect((await signIn(ADMIN.email, 'brand-new-pass', mailEnv)).status).toBe(200)

    await post('/auth/request-password-reset', { email: ADMIN.email, redirectTo: '/reset-password' }, { env: mailEnv })
    const lateToken = await mailedToken(sent)
    vi.setSystemTime(new Date('2026-12-02T11:00:00Z'))
    const late = await post(
      '/auth/reset-password',
      { token: lateToken, newPassword: 'too-late-pass' },
      { env: mailEnv },
    )
    expect(late.status).toBe(400)
    expect((await signIn(ADMIN.email, 'brand-new-pass', mailEnv)).status).toBe(200)
  })

  it('sends nothing for an unknown email but answers the same', async () => {
    const sent = captureMail()
    await setUpAdmin(mailEnv)
    const asked = await post(
      '/auth/request-password-reset',
      { email: 'nobody@app.test', redirectTo: '/reset-password' },
      { env: mailEnv },
    )
    expect(asked.status).toBe(200)
    expect(sent).toHaveLength(0)
  })

  it('tells the browser that reset goes through the administrator when no mail sender is set', async () => {
    await setUpAdmin()
    expect(await session()).toMatchObject({ passwordReset: 'administrator' })
    expect(
      (await post('/auth/request-password-reset', { email: ADMIN.email, redirectTo: '/reset-password' })).status,
    ).not.toBe(200)
  })
})

describe('members', () => {
  async function addMember(adminCookie: string) {
    const created = await post(
      '/auth/admin/create-user',
      { name: 'Mama', email: 'Mama@App.test', password: 'initial-pass-1', role: 'user' },
      { cookie: adminCookie },
    )
    expect(created.status).toBe(200)
  }

  it('must choose their own password before using the API [spec: auth/member-blocked-until-password-changed]', async () => {
    const adminCookie = await setUpAdmin()
    await addMember(adminCookie)

    const memberCookie = sessionCookieFrom(await signIn('mama@app.test', 'initial-pass-1'))
    expect(await session(memberCookie)).toMatchObject({ user: { role: 'user', mustChangePassword: true } })
    const blocked = await request('/api/library-states', { cookie: memberCookie })
    expect(blocked.status).toBe(403)
    expect(await blocked.json()).toMatchObject({ type: expect.stringContaining('/problems/password-change-required') })

    const same = await post('/auth/password/choose', { password: 'initial-pass-1' }, { cookie: memberCookie })
    expect(same.status).toBe(422)
    expect((await post('/auth/password/choose', { password: 'only-mine-42' }, { cookie: memberCookie })).status).toBe(
      204,
    )

    expect(await session(memberCookie)).toMatchObject({ user: { mustChangePassword: false } })
    expect((await request('/api/library-states', { cookie: memberCookie })).status).toBe(200)
    expect((await signIn('mama@app.test', 'only-mine-42')).status).toBe(200)
    expect((await post('/auth/password/choose', { password: 'another-one-9' }, { cookie: memberCookie })).status).toBe(
      409,
    )
  })

  it('must choose a new password again after the administrator resets it', async () => {
    const adminCookie = await setUpAdmin()
    await addMember(adminCookie)
    const memberId = (
      (await env.DB.prepare("SELECT id FROM users WHERE email = 'mama@app.test'").first()) as { id: string }
    ).id
    await env.DB.prepare('UPDATE users SET must_change_password = 0 WHERE id = ?').bind(memberId).run()

    const reset = await post(
      '/auth/admin/set-user-password',
      { userId: memberId, newPassword: 'reset-by-admin' },
      { cookie: adminCookie },
    )
    expect(reset.status).toBe(200)

    const memberCookie = sessionCookieFrom(await signIn('mama@app.test', 'reset-by-admin'))
    expect(await session(memberCookie)).toMatchObject({ user: { mustChangePassword: true } })
  })

  it('cannot be added by a member', async () => {
    const adminCookie = await setUpAdmin()
    await addMember(adminCookie)
    const memberCookie = sessionCookieFrom(await signIn('mama@app.test', 'initial-pass-1'))
    const denied = await post(
      '/auth/admin/create-user',
      { name: 'Friend', email: 'friend@app.test', password: 'friend-pass-1', role: 'admin' },
      { cookie: memberCookie },
    )
    expect(denied.status).toBe(403)
  })
})
