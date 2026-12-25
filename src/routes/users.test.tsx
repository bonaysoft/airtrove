import type { MemberDetail, MemberSummary } from '@shared/types/views'
import { fireEvent, screen, waitFor, within } from '@testing-library/react'
import { HttpResponse, http } from 'msw'
import { describe, expect, it, vi } from 'vitest'
import { editionSummary } from '@/test/edition'
import { server } from '@/test/msw'
import { renderApp } from '@/test/render-app'
import { generateInitialPassword } from './users'

const noQuotas = { movie: null, tv: null, music: null, book: null }

function summary(input: Partial<MemberSummary> & Pick<MemberSummary, 'id' | 'name'>): MemberSummary {
  return {
    email: `${input.name.toLowerCase()}@example.com`,
    role: 'user',
    mustChangePassword: false,
    autoApprove: false,
    weeklyQuotas: noQuotas,
    lastActiveAt: null,
    watching: null,
    monthRequests: 0,
    invitation: null,
    ...input,
  }
}

function detail(member: MemberSummary): MemberDetail {
  return { ...member, monthWatched: 0, recentRequests: [], devices: [] }
}

function serveMembers(members: MemberSummary[]) {
  const sent: Array<{ method: string; id: string; body?: unknown }> = []
  const find = (id: string) => members.find((member) => member.id === id) as MemberSummary
  server.use(
    http.get('/api/members', () => HttpResponse.json({ items: members })),
    http.get('/api/members/:id', ({ params }) => {
      const member = find(String(params.id))
      return member ? HttpResponse.json(detail(member)) : new HttpResponse(null, { status: 404 })
    }),
    http.patch('/api/members/:id', async ({ params, request }) => {
      const body = (await request.json()) as Partial<MemberSummary>
      sent.push({ method: 'PATCH', id: String(params.id), body })
      const member = find(String(params.id))
      Object.assign(
        member,
        body,
        body.weeklyQuotas ? { weeklyQuotas: { ...member.weeklyQuotas, ...body.weeklyQuotas } } : {},
      )
      if (body.role === 'admin') member.autoApprove = true
      return HttpResponse.json(detail(member))
    }),
    http.delete('/api/members/:id', ({ params }) => {
      sent.push({ method: 'DELETE', id: String(params.id) })
      members.splice(
        members.findIndex((member) => member.id === params.id),
        1,
      )
      return new HttpResponse(null, { status: 204 })
    }),
  )
  return sent
}

const admin = summary({ id: 'admin-1', name: 'Saltbo', role: 'admin', autoApprove: true })

describe('Users', () => {
  it('counts members against Community’s limit, and only the number on Pro [spec: editions/members-count]', async () => {
    const members = [admin, summary({ id: 'm1', name: 'Mama' }), summary({ id: 'm2', name: 'Lin' })]
    serveMembers(members)
    server.use(http.get('/api/edition', () => HttpResponse.json(editionSummary({ used: { members: 3 } }))))
    const view = renderApp('/admin/users')
    const heading = await screen.findByRole('heading', { name: /Members/u })
    await waitFor(() => expect(within(heading).getByText('3 / 5')).toBeInTheDocument())
    view.unmount()

    server.use(
      http.get('/api/edition', () => HttpResponse.json(editionSummary({ edition: 'pro', used: { members: 3 } }))),
    )
    renderApp('/admin/users')
    const proHeading = await screen.findByRole('heading', { name: /Members/u })
    await waitFor(() => expect(within(proHeading).getByText('3')).toBeInTheDocument())
  })

  it('explains that a sixth member needs Pro instead of opening Add member', async () => {
    const members = [admin, summary({ id: 'm1', name: 'Mama' })]
    serveMembers(members)
    server.use(http.get('/api/edition', () => HttpResponse.json(editionSummary({ used: { members: 5 } }))))
    renderApp('/admin/users?member=m1')
    const add = await screen.findByRole('button', { name: 'Add member' })
    await waitFor(() => {
      fireEvent.click(add)
      expect(screen.getByRole('dialog', { name: 'Member limit reached' })).toBeInTheDocument()
    })
  })

  it('lists members with how they request, what they watch and this month [spec: users/page]', async () => {
    serveMembers([
      admin,
      summary({
        id: 'm1',
        name: 'Mama',
        autoApprove: true,
        monthRequests: 6,
        lastActiveAt: new Date().toISOString(),
        watching: {
          kind: 'episode',
          tmdbId: 126308,
          title: 'Shōgun',
          seasonNumber: 2,
          episodeNumber: 3,
          imageUrl: 'https://image.tmdb.org/t/p/w92/shogun.jpg',
        },
      }),
      summary({ id: 'm2', name: 'Kobayashi', monthRequests: 1, lastActiveAt: '2025-11-20T08:00:00Z' }),
    ])
    server.use(
      http.get('/api/members/m1', () =>
        HttpResponse.json({
          ...detail(
            summary({
              id: 'm1',
              name: 'Mama',
              autoApprove: true,
              monthRequests: 6,
              weeklyQuotas: { ...noQuotas, movie: 3, book: 0 },
            }),
          ),
          monthWatched: 14,
          recentRequests: [{ id: 'r1', mediaKey: 'tmdb:movie:1', title: 'Dune', imageUrl: null }],
          devices: [
            { kind: 'app', client: 'Infuse', device: 'iPad', lastSeenAt: new Date().toISOString() },
            {
              kind: 'browser',
              userAgent:
                'Mozilla/5.0 (Macintosh; Intel Mac OS X 14_0) AppleWebKit/605.1.15 Version/17.0 Safari/605.1.15',
              lastSeenAt: new Date().toISOString(),
            },
            {
              kind: 'browser',
              userAgent:
                'Mozilla/5.0 (Macintosh; Intel Mac OS X 15_1) AppleWebKit/605.1.15 Version/18.0 Safari/605.1.15',
              lastSeenAt: new Date().toISOString(),
            },
          ],
        }),
      ),
    )
    renderApp('/admin/users?member=m1')

    const list = await screen.findByRole('region', { name: 'Users' })
    const mama = await within(list).findByRole('button', { name: /Mama/ })
    expect(mama).toHaveTextContent('Auto-approve')
    expect(mama).toHaveTextContent('Watching Shōgun S2E3')
    expect(mama).toHaveTextContent('Active just now')
    expect(mama.querySelector('img')).toHaveAttribute('src', 'https://image.tmdb.org/t/p/w92/shogun.jpg')
    expect(mama.querySelector('img')).toHaveClass('h-[39px]', 'w-[26px]')
    expect(mama).toHaveTextContent('6 requests')
    expect(within(list).getByRole('button', { name: /Kobayashi/ })).toHaveTextContent('Needs approval')
    expect(within(list).getByRole('button', { name: /Kobayashi/ })).toHaveTextContent('Active Nov 20, 2025')
    expect(within(list).getByRole('button', { name: /Saltbo/ })).toHaveTextContent('Administrator')

    const panel = await screen.findByRole('complementary', { name: 'Mama' })
    expect(await within(panel).findByText('14')).toBeInTheDocument()
    expect(within(panel).getByText('Watched this month')).toBeInTheDocument()
    expect(within(panel).getByTitle('Dune')).toBeInTheDocument()
    expect(within(panel).getByText('Member · Not signed in yet')).toBeInTheDocument()
    expect(within(panel).getByText('3 films a week, no books')).toBeInTheDocument()
    expect(within(panel).getByText('iPad · Infuse · Mac · Safari')).toBeInTheDocument()
    expect(
      within(within(panel).getByText('Devices', { selector: 'dt' }).parentElement as HTMLElement).getByText('2'),
    ).toBeInTheDocument()

    fireEvent.click(within(list).getByRole('button', { name: /Kobayashi/ }))
    expect(await screen.findByRole('complementary', { name: 'Kobayashi' })).toBeInTheDocument()
  })

  it('on a phone, choosing a member brings their details into view [spec: users/page]', async () => {
    serveMembers([admin, summary({ id: 'm1', name: 'Mama' })])
    const scrolled = vi.fn()
    vi.spyOn(window, 'matchMedia').mockImplementation(
      (query: string) =>
        ({
          matches: query === '(max-width: 1023px)',
          media: query,
          addEventListener: () => {},
          removeEventListener: () => {},
        }) as unknown as MediaQueryList,
    )
    Element.prototype.scrollIntoView = scrolled
    renderApp('/admin/users')

    const list = await screen.findByRole('region', { name: 'Users' })
    fireEvent.click(await within(list).findByRole('button', { name: /Mama/ }))
    expect(await screen.findByRole('complementary', { name: 'Mama' })).toBeInTheDocument()
    await waitFor(() => expect(scrolled).toHaveBeenCalledWith({ behavior: 'smooth', block: 'start' }))
    vi.restoreAllMocks()
  })

  it('turns auto-approval off and sets weekly quotas', async () => {
    const sent = serveMembers([admin, summary({ id: 'm1', name: 'Mama', autoApprove: true })])
    renderApp('/admin/users?member=m1')

    const panel = await screen.findByRole('complementary', { name: 'Mama' })
    fireEvent.click(await within(panel).findByRole('switch', { name: 'Auto-approve' }))
    await waitFor(() => expect(sent).toContainEqual({ method: 'PATCH', id: 'm1', body: { autoApprove: false } }))
    expect(
      await within(await screen.findByRole('region', { name: 'Users' })).findByText('Needs approval'),
    ).toBeInTheDocument()

    fireEvent.click(within(panel).getByRole('button', { name: 'Set' }))
    const dialog = await screen.findByRole('dialog')
    fireEvent.change(within(dialog).getByLabelText('Films'), { target: { value: 'many' } })
    fireEvent.change(within(dialog).getByLabelText('Albums'), { target: { value: '5' } })
    fireEvent.click(within(dialog).getByRole('button', { name: 'Save' }))
    expect(await within(dialog).findByText('Enter a whole number from 0 to 100')).toBeInTheDocument()
    fireEvent.change(within(dialog).getByLabelText('Films'), { target: { value: '2' } })
    fireEvent.click(within(dialog).getByRole('button', { name: 'Save' }))
    await waitFor(() =>
      expect(sent).toContainEqual({
        method: 'PATCH',
        id: 'm1',
        body: { weeklyQuotas: { movie: 2, tv: null, music: 5, book: null } },
      }),
    )
  })

  it('makes a member an administrator, and removes a member after confirming', async () => {
    const sent = serveMembers([admin, summary({ id: 'm1', name: 'Mama' }), summary({ id: 'm2', name: 'Kobayashi' })])
    renderApp('/admin/users?member=m1')

    let panel = await screen.findByRole('complementary', { name: 'Mama' })
    fireEvent.click(await within(panel).findByRole('button', { name: 'Administrator' }))
    await waitFor(() => expect(sent).toContainEqual({ method: 'PATCH', id: 'm1', body: { role: 'admin' } }))
    expect(await within(panel).findByText('Make them a member first to remove them')).toBeInTheDocument()

    fireEvent.click(
      within(await screen.findByRole('region', { name: 'Users' })).getByRole('button', { name: /Kobayashi/ }),
    )
    panel = await screen.findByRole('complementary', { name: 'Kobayashi' })
    fireEvent.click(await within(panel).findByRole('button', { name: 'Remove' }))
    const dialog = await screen.findByRole('dialog')
    expect(dialog).toHaveTextContent('kept for 30 days')
    fireEvent.click(within(dialog).getByRole('button', { name: 'Remove' }))
    await waitFor(() => expect(sent).toContainEqual({ method: 'DELETE', id: 'm2' }))
    await waitFor(() => expect(screen.queryByRole('button', { name: /Kobayashi/ })).not.toBeInTheDocument())
  })

  it('does not offer an administrator a change to their own role or removal', async () => {
    serveMembers([summary({ id: 'admin-1', name: 'Test Admin', role: 'admin', autoApprove: true })])
    renderApp('/admin/users')

    const panel = await screen.findByRole('complementary', { name: 'Test Admin' })
    expect(await within(panel).findByText('You cannot change your own role')).toBeInTheDocument()
    expect(within(panel).queryByRole('button', { name: 'Remove' })).not.toBeInTheDocument()
    expect(within(panel).getByRole('switch', { name: 'Auto-approve' })).toHaveAttribute('aria-disabled', 'true')
  })

  it('invites by email and shows the address and link it sent [spec: users/invite-dialog]', async () => {
    const members = [admin]
    let created: Record<string, unknown> | undefined
    serveMembers(members)
    server.use(
      http.get('/api/edition', () => HttpResponse.json(editionSummary({ edition: 'pro' }))),
      http.post('/api/invitations', async ({ request }) => {
        created = (await request.json()) as Record<string, unknown>
        if (created.email === 'mama@example.com') {
          members.push(
            summary({
              id: 'm1',
              name: 'Mama',
              mustChangePassword: false,
              invitation: { id: 'inv-1', expiresAt: new Date(Date.now() + 7 * 86_400_000).toISOString() },
            }),
          )
        }
        return HttpResponse.json(
          {
            id: 'inv-1',
            memberId: 'm1',
            email: 'mama@example.com',
            expiresAt: new Date(Date.now() + 7 * 86_400_000).toISOString(),
            link: 'https://app.test/join?token=invite-token-1',
            mailed: false,
          },
          { status: 201 },
        )
      }),
    )
    renderApp('/admin/users')

    fireEvent.click(await screen.findByRole('button', { name: 'Add member' }))
    const dialog = await screen.findByRole('dialog')
    fireEvent.click(within(dialog).getByRole('button', { name: /Email an invite/ }))
    expect(within(dialog).queryByLabelText('Initial password')).not.toBeInTheDocument()

    fireEvent.change(within(dialog).getByLabelText('Name'), { target: { value: 'Mama' } })
    fireEvent.change(within(dialog).getByLabelText('Email'), { target: { value: 'Mama@Example.com' } })
    fireEvent.click(within(dialog).getByRole('button', { name: 'Send invite' }))

    expect(await within(dialog).findByText('Invitation sent to Mama')).toBeInTheDocument()
    expect(within(dialog).getByText(/mama@example\.com/)).toBeInTheDocument()
    expect(within(dialog).getByText('https://app.test/join?token=invite-token-1')).toBeInTheDocument()
    expect(created).toEqual({ name: 'Mama', email: 'mama@example.com' })

    fireEvent.click(within(dialog).getByRole('button', { name: 'Done' }))
    expect(await screen.findByText('Waiting for them to set a password')).toBeInTheDocument()
  })

  it('sends an invitation again, and cancelling it takes the member who never joined [spec: users/invite-dialog]', async () => {
    const members = [
      admin,
      summary({
        id: 'm1',
        name: 'Mama',
        invitation: { id: 'inv-1', expiresAt: new Date(Date.now() + 7 * 86_400_000).toISOString() },
      }),
    ]
    const sent: Array<{ method: string; path: string; body?: unknown }> = []
    serveMembers(members)
    server.use(
      http.get('/api/edition', () => HttpResponse.json(editionSummary({ edition: 'pro' }))),
      http.post('/api/invitations', async ({ request }) => {
        sent.push({ method: 'POST', path: '/api/invitations', body: await request.json() })
        return HttpResponse.json(
          {
            id: 'inv-2',
            memberId: 'm1',
            email: 'mama@example.com',
            expiresAt: new Date(Date.now() + 7 * 86_400_000).toISOString(),
            link: 'https://app.test/join?token=invite-token-2',
            mailed: true,
          },
          { status: 201 },
        )
      }),
      http.delete('/api/invitations/:id', ({ params }) => {
        sent.push({ method: 'DELETE', path: `/api/invitations/${params.id}` })
        members.splice(
          members.findIndex((member) => member.id === 'm1'),
          1,
        )
        return new HttpResponse(null, { status: 204 })
      }),
    )
    renderApp('/admin/users?member=m1')

    const panel = await screen.findByRole('complementary', { name: 'Mama' })
    expect(await within(panel).findByText('Invited')).toBeInTheDocument()
    fireEvent.click(within(panel).getByRole('button', { name: 'Send again' }))
    await waitFor(() =>
      expect(sent).toContainEqual({
        method: 'POST',
        path: '/api/invitations',
        body: { name: 'Mama', email: 'mama@example.com' },
      }),
    )

    fireEvent.click(within(panel).getByRole('button', { name: 'Cancel invitation' }))
    await waitFor(() => expect(sent).toContainEqual({ method: 'DELETE', path: '/api/invitations/inv-1' }))
    await waitFor(() => expect(screen.queryByText('Mama')).not.toBeInTheDocument())
  })

  it('adds a member with an initial password and shows what to hand over', async () => {
    const members = [admin]
    let created: Record<string, unknown> | undefined
    serveMembers(members)
    server.use(
      http.post('/auth/admin/create-user', async ({ request }) => {
        created = (await request.json()) as Record<string, unknown>
        if (created.email === 'taken@example.com') {
          return HttpResponse.json({ code: 'USER_ALREADY_EXISTS_USE_ANOTHER_EMAIL' }, { status: 400 })
        }
        members.push(summary({ id: 'm1', name: 'Mama', mustChangePassword: true }))
        return HttpResponse.json({ user: { id: 'm1' } })
      }),
    )
    renderApp('/admin/users')

    fireEvent.click(await screen.findByRole('button', { name: 'Add member' }))
    const dialog = await screen.findByRole('dialog')
    const password = within(dialog).getByLabelText('Initial password') as HTMLInputElement
    expect(password.value).toMatch(/^[a-z]{4}-[a-z]{4}-[a-z]{4}-[a-z]{4}$/)

    fireEvent.click(within(dialog).getByRole('button', { name: 'Create account' }))
    expect(await within(dialog).findByText('Enter a name')).toBeInTheDocument()
    expect(within(dialog).getByText('Enter a complete email address')).toBeInTheDocument()

    fireEvent.change(within(dialog).getByLabelText('Name'), { target: { value: 'Mama' } })
    fireEvent.change(within(dialog).getByLabelText('Email'), { target: { value: 'taken@example.com' } })
    fireEvent.click(within(dialog).getByRole('button', { name: 'Create account' }))
    expect(await within(dialog).findByText('This email already has an account')).toBeInTheDocument()

    fireEvent.change(within(dialog).getByLabelText('Email'), { target: { value: 'Mama@Example.com' } })
    fireEvent.click(within(dialog).getByRole('button', { name: 'Create account' }))
    expect(await within(dialog).findByText('Mama added')).toBeInTheDocument()
    expect(created).toEqual({ name: 'Mama', email: 'mama@example.com', password: password.value, role: 'user' })
    expect(within(dialog).getByText('mama@example.com')).toBeInTheDocument()
    expect(within(dialog).getByText(password.value)).toBeInTheDocument()
    expect(within(dialog).getByText(`${window.location.origin}/login`)).toBeInTheDocument()

    fireEvent.click(within(dialog).getByRole('button', { name: 'Done' }))
    expect(await screen.findByText(/Waiting for first sign-in/)).toBeInTheDocument()
  })

  it("resets a member's password to a new initial one", async () => {
    let reset: unknown
    serveMembers([admin, summary({ id: 'm1', name: 'Mama' })])
    server.use(
      http.post('/auth/admin/set-user-password', async ({ request }) => {
        reset = await request.json()
        return HttpResponse.json({ status: true })
      }),
    )
    renderApp('/admin/users?member=m1')

    const panel = await screen.findByRole('complementary', { name: 'Mama' })
    fireEvent.click(await within(panel).findByRole('button', { name: 'Reset password' }))
    const dialog = await screen.findByRole('dialog')
    const password = (within(dialog).getByLabelText('Initial password') as HTMLInputElement).value
    fireEvent.click(within(dialog).getByRole('button', { name: 'Reset password' }))
    await waitFor(() => expect(reset).toEqual({ userId: 'm1', newPassword: password }))
    expect(await within(dialog).findByText(password)).toBeInTheDocument()
  })
})

it('generates initial passwords of four letter groups', () => {
  expect(generateInitialPassword()).toMatch(/^[a-z]{4}-[a-z]{4}-[a-z]{4}-[a-z]{4}$/)
  expect(generateInitialPassword()).not.toBe(generateInitialPassword())
})
