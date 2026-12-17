import { env } from 'cloudflare:test'
import { app } from '@server/app'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createFakeCloud } from '../../scripts/fake-cloud/cloud'
import { SESSION_COOKIE } from './sessions'

const ORIGIN = 'https://app.test'
const CLOUD = 'https://cloud.test'
const ADMIN = { name: 'Saltbo', email: 'admin@app.test', password: 'orbit-lamp-77' }
type TestEnv = typeof env

interface SentMail {
  to: string
  subject: string
  text: string
}

function mailEnv(sent: SentMail[]): TestEnv {
  return {
    ...env,
    EMAIL: {
      async send(message: { from: { email: string }; to: string; subject: string; text: string }) {
        expect(message.from.email).toBe('no-reply@app.test')
        sent.push({ to: message.to, subject: message.subject, text: message.text })
        return { messageId: 'message-1' }
      },
    } as unknown as SendEmail,
    settings: { ...env.settings, mailFrom: 'no-reply@app.test' },
  }
}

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
  return cookie.split(';')[0] as string
}

async function setUpAdmin(testEnv: TestEnv) {
  const response = await post('/auth/setup', ADMIN, { env: testEnv })
  expect(response.status).toBe(201)
  return sessionCookieFrom(response)
}

interface Invitation {
  id: string
  memberId: string
  email: string
  expiresAt: string
  link: string
  mailed: boolean
}

async function invite(testEnv: TestEnv, cookie: string, input = { name: 'Mama', email: 'Mama@App.test' }) {
  const response = await post('/api/invitations', input, { cookie, env: testEnv })
  expect(response.status).toBe(201)
  return { invitation: (await response.json()) as Invitation, response }
}

function mailLink(sent: SentMail[]): { link: string; token: string } {
  const text = sent.at(-1)?.text ?? ''
  const link = text.match(/https:\/\/\S+\/join\?token=\S+/u)?.[0]
  expect(link).toBeDefined()
  return { link: link as string, token: new URL(link as string).searchParams.get('token') as string }
}

async function proCloud(sent: SentMail[]) {
  const testEnv = mailEnv(sent)
  const cloud = createFakeCloud({ origin: CLOUD })
  const originalFetch = globalThis.fetch
  vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const outgoing = new Request(input, init)
    if (new URL(outgoing.url).origin !== CLOUD) return originalFetch(input, init)
    return cloud.handle(outgoing)
  })
  const cloudEnv = { ...testEnv, CLOUD_ORIGIN: CLOUD }
  const cookie = await setUpAdmin(cloudEnv)
  const claim = (await (await post('/api/license/claims', {}, { cookie, env: cloudEnv })).json()) as {
    userCode: string
  }
  cloud.approveClaim(claim.userCode, { id: 'acc_1', name: 'Saltbo' })
  const synced = await post('/api/license/syncs', {}, { cookie, env: cloudEnv })
  expect(synced.status).toBe(201)
  const { license } = (await synced.json()) as { license: { instanceId: string } }
  cloud.grant(license.instanceId, ['pro'])
  expect((await post('/api/license/syncs', {}, { cookie, env: cloudEnv })).status).toBe(201)
  return { cookie, env: cloudEnv }
}

async function members(testEnv: TestEnv, cookie: string) {
  const response = await request('/api/members', { cookie, env: testEnv })
  expect(response.status).toBe(200)
  return (await response.json()) as {
    items: Array<{ id: string; email: string; invitation: { id: string; expiresAt: string } | null }>
  }
}

describe('inviting a member by email', { timeout: 30_000 }, () => {
  it('mails one link whose page sets the invited password, and signs that person in [spec: users/invite-mail]', async () => {
    const sent: SentMail[] = []
    const { cookie, env: testEnv } = await proCloud(sent)

    const { invitation, response } = await invite(testEnv, cookie)
    expect(response.headers.get('location')).toBe(`${ORIGIN}/api/invitations/${invitation.id}`)
    expect(invitation).toMatchObject({ email: 'mama@app.test', mailed: true })
    expect(sent).toHaveLength(1)
    expect(sent[0]?.to).toBe('mama@app.test')
    const { link, token } = mailLink(sent)
    expect(link).toBe(invitation.link)

    const listed = await members(testEnv, cookie)
    expect(listed.items.find((item) => item.email === 'mama@app.test')).toMatchObject({
      invitation: { id: invitation.id, expiresAt: invitation.expiresAt },
    })

    const edition = await request('/api/edition', { cookie, env: testEnv })
    expect(await edition.json()).toMatchObject({
      usage: expect.arrayContaining([expect.objectContaining({ limit: 'members', used: 2 })]),
    })

    const opened = await request(`/auth/invitations/${token}`, { env: testEnv })
    expect(opened.status).toBe(200)
    expect(await opened.json()).toEqual({
      memberId: invitation.memberId,
      name: 'Mama',
      email: 'mama@app.test',
      expiresAt: invitation.expiresAt,
    })

    const accepted = await post(`/auth/invitations/${token}/password`, { password: 'hers-to-keep-1' }, { env: testEnv })
    expect(accepted.status).toBe(204)
    const memberCookie = sessionCookieFrom(accepted)

    const session = (await (await request('/auth/session', { cookie: memberCookie, env: testEnv })).json()) as {
      user: { email: string; role: string; mustChangePassword: boolean }
    }
    expect(session.user).toMatchObject({ email: 'mama@app.test', role: 'user', mustChangePassword: false })
    expect((await request('/api/library/states', { cookie: memberCookie, env: testEnv })).status).toBe(200)
    expect(
      (await post('/auth/sign-in/email', { email: 'mama@app.test', password: 'hers-to-keep-1' }, { env: testEnv }))
        .status,
    ).toBe(200)

    expect(sent).toHaveLength(1)
    expect((await members(testEnv, cookie)).items.map((item) => item.email)).toContain('mama@app.test')
  })

  it('stops the link working once it was used, after seven days, and once a new one is sent [spec: users/invite-once]', async () => {
    const sent: SentMail[] = []
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(new Date('2026-12-09T10:00:00Z'))
    const { cookie, env: testEnv } = await proCloud(sent)

    const { invitation } = await invite(testEnv, cookie)
    const first = mailLink(sent)
    await post(`/auth/invitations/${first.token}/password`, { password: 'hers-to-keep-1' }, { env: testEnv })
    expect((await request(`/auth/invitations/${first.token}`, { env: testEnv })).status).toBe(404)
    expect(
      (await post(`/auth/invitations/${first.token}/password`, { password: 'another-one-2' }, { env: testEnv })).status,
    ).toBe(404)

    const again = await post('/api/invitations', { name: 'Mama', email: 'mama@app.test' }, { cookie, env: testEnv })
    expect(again.status).toBe(409)
    expect(await again.json()).toMatchObject({ type: `${ORIGIN}/problems/member-exists` })

    const second = await invite(testEnv, cookie, { name: 'Dad', email: 'dad@app.test' })
    const secondToken = mailLink(sent).token
    const refused = await post(
      `/auth/invitations/${secondToken}/password`,
      { password: 'his-to-keep-1' },
      { env: testEnv },
    )
    expect(refused.status).toBe(204)

    await invite(testEnv, cookie, { name: 'Lin', email: 'lin@app.test' })
    const thirdToken = mailLink(sent).token
    expect((await request(`/auth/invitations/${thirdToken}`, { env: testEnv })).status).toBe(200)
    await invite(testEnv, cookie, { name: 'Lin', email: 'lin@app.test' })
    const replacedToken = mailLink(sent).token
    expect(replacedToken).not.toBe(thirdToken)
    expect((await request(`/auth/invitations/${thirdToken}`, { env: testEnv })).status).toBe(404)
    expect((await request(`/auth/invitations/${replacedToken}`, { env: testEnv })).status).toBe(200)

    expect((await members(testEnv, cookie)).items.filter((item) => item.invitation !== null)).toEqual([
      expect.objectContaining({ email: 'lin@app.test' }),
    ])

    vi.setSystemTime(new Date('2026-12-16T09:59:59Z'))
    expect((await request(`/auth/invitations/${replacedToken}`, { env: testEnv })).status).toBe(200)
    vi.setSystemTime(new Date('2026-12-16T10:00:00Z'))
    expect((await request(`/auth/invitations/${replacedToken}`, { env: testEnv })).status).toBe(404)
    expect(invitation.id).not.toBe(second.invitation.id)
  })

  it('refuses to invite on Community and leaves no member behind [spec: users/invite-pro]', async () => {
    const sent: SentMail[] = []
    const testEnv = mailEnv(sent)
    const cookie = await setUpAdmin(testEnv)

    const refused = await post('/api/invitations', { name: 'Mama', email: 'mama@app.test' }, { cookie, env: testEnv })
    expect(refused.status).toBe(403)
    expect(await refused.json()).toMatchObject({
      type: `${ORIGIN}/problems/pro-required`,
      feature: 'emailInvites',
    })

    expect(sent).toHaveLength(0)
    expect((await members(testEnv, cookie)).items.map((item) => item.email)).toEqual(['admin@app.test'])
    expect(await env.DB.prepare('SELECT COUNT(*) AS total FROM user_invitations').first()).toEqual({ total: 0 })
  })

  it('cancels an invitation and takes the member who never joined with it', async () => {
    const sent: SentMail[] = []
    const { cookie, env: testEnv } = await proCloud(sent)
    const { invitation } = await invite(testEnv, cookie)
    const { token } = mailLink(sent)

    const cancelled = await request(`/api/invitations/${invitation.id}`, { method: 'DELETE', cookie, env: testEnv })
    expect(cancelled.status).toBe(204)
    expect((await members(testEnv, cookie)).items.map((item) => item.email)).toEqual(['admin@app.test'])
    expect((await request(`/auth/invitations/${token}`, { env: testEnv })).status).toBe(404)
    const cancelledAgain = await request(`/api/invitations/${invitation.id}`, {
      method: 'DELETE',
      cookie,
      env: testEnv,
    })
    expect(cancelledAgain.status).toBe(404)
  })

  it('refuses a member, and a link from another origin', async () => {
    const sent: SentMail[] = []
    const { cookie, env: testEnv } = await proCloud(sent)

    await invite(testEnv, cookie, { name: 'Lin', email: 'lin@app.test' })
    const memberCookie = sessionCookieFrom(
      await post(
        `/auth/invitations/${mailLink(sent).token}/password`,
        { password: 'hers-to-keep-1' },
        { env: testEnv },
      ),
    )
    const asMember = await post(
      '/api/invitations',
      { name: 'Friend', email: 'friend@app.test' },
      { cookie: memberCookie, env: testEnv },
    )
    expect(asMember.status).toBe(403)

    await invite(testEnv, cookie, { name: 'Dad', email: 'dad@app.test' })
    const { token } = mailLink(sent)
    const foreign = await request(`/auth/invitations/${token}/password`, {
      method: 'POST',
      body: JSON.stringify({ password: 'his-to-keep-1' }),
      headers: { origin: 'https://evil.test', 'content-type': 'application/json' },
      env: testEnv,
    })
    expect(foreign.status).toBe(403)
    expect((await request(`/auth/invitations/${token}`, { env: testEnv })).status).toBe(200)
  })
})
