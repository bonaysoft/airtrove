import { fireEvent, screen, waitFor, within } from '@testing-library/react'
import { HttpResponse, http } from 'msw'
import { afterEach, describe, expect, it, vi } from 'vitest'
import i18n from '@/i18n'
import { server } from '@/test/msw'
import { paged } from '@/test/paged'
import { pageOf } from '@/test/pages'
import { renderApp } from '@/test/render-app'

const emptyStorages = { items: [], pagination: { page: 1, pageSize: 50, totalItems: 0, totalPages: 0 } }

describe('personal settings', () => {
  it('holds only the profile and connectors, and the old storages address opens the system Storages page', async () => {
    server.use(
      http.get('/api/connectors', () => HttpResponse.json({ items: [] })),
      http.get('/api/stremio-addon', () => HttpResponse.json(stremioLink('first'))),
    )
    serveAccount()
    const settings = renderApp('/settings', { role: 'user' })

    const main = (await screen.findByRole('heading', { level: 2, name: 'Account' })).closest('main')
    if (!main) throw new Error('Expected the settings page.')
    expect(within(main).getByRole('heading', { level: 2, name: 'Players' })).toBeInTheDocument()
    expect(within(main).getByRole('heading', { level: 2, name: 'Imports' })).toBeInTheDocument()
    expect(within(main).queryByText(/storage/i)).toBeNull()
    expect(within(main).queryByText(/downloader/i)).toBeNull()
    settings.unmount()

    server.use(
      http.get('/api/storages', () => HttpResponse.json(emptyStorages)),
      http.get('/api/storage-usage', () =>
        HttpResponse.json({ storages: [], library: { movies: 0, series: 0, episodes: 0 } }),
      ),
      http.get('/api/storage-scans', () => HttpResponse.json(emptyStorages)),
      http.get('/api/storage-scan-files', () => HttpResponse.json(paged({ items: [] }))),
    )
    const legacy = renderApp('/storages')
    expect(await screen.findByRole('heading', { level: 2, name: 'Storages' })).toBeInTheDocument()
    expect(legacy.router.state.location.pathname).toBe('/admin/storages')
  })
})

function serveAccount({ sessions = 1 }: { sessions?: number } = {}) {
  server.use(
    http.get('/auth/passkey/list-user-passkeys', () =>
      HttpResponse.json([{ id: 'pk-1', name: 'Mac · Safari', createdAt: '2026-11-30T10:00:00.000Z' }]),
    ),
    http.get('/auth/list-sessions', () =>
      HttpResponse.json(
        Array.from({ length: sessions }, (_, index) => ({
          id: `session-${index}`,
          userAgent:
            index === 0
              ? 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) Safari/605.1.15'
              : 'Mozilla/5.0 (iPad) Safari/604.1',
          updatedAt: new Date().toISOString(),
        })),
      ),
    ),
    http.get('/auth/get-session', () => HttpResponse.json({ session: { id: 'session-0' }, user: { id: 'user-1' } })),
  )
}

describe('Settings › Account', () => {
  it('changes the password, manages passkeys, lists devices and signs out [spec: auth/account-security]', async () => {
    let changed: unknown
    let removedPasskey: unknown
    let othersSignedOut = false
    let signedOut = false
    serveAccount({ sessions: 2 })
    server.use(
      http.get('/api/connectors', () => HttpResponse.json({ items: [] })),
      http.get('/api/stremio-addon', () => HttpResponse.json(stremioLink('first'))),
      http.post('/auth/change-password', async ({ request }) => {
        changed = await request.json()
        const body = changed as { currentPassword: string }
        if (body.currentPassword === 'wrong') {
          return HttpResponse.json({ code: 'INVALID_PASSWORD' }, { status: 400 })
        }
        return HttpResponse.json({ token: null, user: {} })
      }),
      http.post('/auth/passkey/delete-passkey', async ({ request }) => {
        removedPasskey = await request.json()
        return HttpResponse.json({ status: true })
      }),
      http.post('/auth/revoke-other-sessions', () => {
        othersSignedOut = true
        return HttpResponse.json({ status: true })
      }),
      http.post('/auth/sign-out', () => {
        signedOut = true
        return HttpResponse.json({ success: true })
      }),
      http.get('/api/app-passwords', () => HttpResponse.json(pageOf([]))),
    )
    const member = {
      user: {
        id: 'user-1',
        name: 'Mama',
        email: 'mama@example.com',
        image: null,
        role: 'user',
        mustChangePassword: false,
      },
      passwordReset: 'administrator',
    }
    const { router } = renderApp('/settings', {
      session: () => (signedOut ? { user: null, setupRequired: false, passwordReset: 'administrator' } : member),
    })

    expect(await screen.findByText('This device · Mac · Safari')).toBeInTheDocument()
    expect(screen.getByText('iPad · Safari')).toBeInTheDocument()
    expect(screen.getByText('2 signed in')).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'Change password' }))
    fireEvent.change(await screen.findByLabelText('Current password'), { target: { value: 'wrong' } })
    fireEvent.change(screen.getByLabelText('New password'), { target: { value: 'orbit-lamp-77' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    expect(await screen.findByText('The current password is incorrect')).toBeInTheDocument()
    fireEvent.change(screen.getByLabelText('Current password'), { target: { value: 'old-password' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(screen.queryByLabelText('Current password')).toBeNull())
    expect(changed).toEqual({
      currentPassword: 'old-password',
      newPassword: 'orbit-lamp-77',
      revokeOtherSessions: true,
    })

    expect(screen.getByRole('button', { name: 'Add' })).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Remove' }))
    expect(await screen.findByText('Remove the passkey “Mac · Safari”?')).toBeInTheDocument()
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Remove' }))
    await waitFor(() => expect(removedPasskey).toEqual({ id: 'pk-1' }))

    fireEvent.click(screen.getByRole('button', { name: 'Sign out other devices' }))
    await waitFor(() => expect(othersSignedOut).toBe(true))

    fireEvent.click(
      within(screen.getByText('Signed-in devices').closest('div')?.parentElement as HTMLElement).getByRole('button', {
        name: 'Sign out',
      }),
    )
    await waitFor(() => expect(signedOut).toBe(true))
    await waitFor(() => expect(router.state.location.pathname).toBe('/login'))
  })
})

describe('Settings › Account › Appearance', () => {
  afterEach(() => {
    window.localStorage.clear()
    delete document.documentElement.dataset.theme
  })

  it('follows the system by default and remembers Light or Dark [spec: appearance/follows-device-until-chosen]', async () => {
    serveAccount()
    server.use(
      http.get('/api/connectors', () => HttpResponse.json({ items: [] })),
      http.get('/api/stremio-addon', () => HttpResponse.json(stremioLink('first'))),
    )
    const first = renderApp('/settings', { role: 'user' })

    const appearance = await screen.findByRole('group', { name: 'Appearance' })
    expect(within(appearance).getByRole('radio', { name: 'System' })).toBeChecked()

    fireEvent.click(within(appearance).getByRole('radio', { name: 'Light' }))
    expect(document.documentElement.dataset.theme).toBe('light')
    expect(window.localStorage.getItem('theme')).toBe('light')
    first.unmount()

    renderApp('/settings', { role: 'user' })
    const again = await screen.findByRole('group', { name: 'Appearance' })
    expect(within(again).getByRole('radio', { name: 'Light' })).toBeChecked()
    fireEvent.click(within(again).getByRole('radio', { name: 'Dark' }))
    expect(document.documentElement.dataset.theme).toBe('dark')
    expect(window.localStorage.getItem('theme')).toBe('dark')
  })
})

describe('the Stremio addon card', () => {
  it('shows the addon link and replaces it on reset', async () => {
    let resets = 0
    server.use(
      http.get('/api/connectors', () => HttpResponse.json({ items: [] })),
      http.get('/api/stremio-addon', () => HttpResponse.json(stremioLink('first'))),
      http.post('/api/stremio-addon/tokens', () => {
        resets += 1
        return HttpResponse.json(stremioLink('second'), { status: 201 })
      }),
    )
    serveAccount()
    renderApp('/settings', { role: 'user' })

    const field = await screen.findByLabelText('Addon URL')
    await waitFor(() => expect(field).toHaveValue(stremioLink('first').manifestUrl))
    fireEvent.click(screen.getByRole('button', { name: 'Reset link' }))
    await waitFor(() => expect(field).toHaveValue(stremioLink('second').manifestUrl))
    expect(resets).toBe(1)
  })
})

describe('Settings › Players', () => {
  it('copies the server address, creates and revokes app passwords, and picks the default player [spec: playback/player-switch]', async () => {
    const passwords = [
      {
        id: 'ap-1',
        name: 'Living room · Infuse',
        createdAt: '2026-11-01T00:00:00.000Z',
        lastUsedAt: new Date(Date.now() - 3 * 86_400_000).toISOString(),
      },
    ]
    let created: unknown
    let revoked: string | null = null
    let defaultPlayer: unknown = null
    server.use(
      http.get('/api/connectors', () => HttpResponse.json({ items: [] })),
      http.get('/api/stremio-addon', () => HttpResponse.json(stremioLink('first'))),
      http.get('/api/app-passwords', () => HttpResponse.json(pageOf(passwords))),
      http.post('/api/app-passwords', async ({ request }) => {
        created = await request.json()
        passwords.push({ id: 'ap-2', name: 'MacBook · IINA', createdAt: new Date().toISOString(), lastUsedAt: '' })
        return HttpResponse.json(
          { id: 'ap-2', name: 'MacBook · IINA', password: 'abcd-efgh-ijkl', createdAt: new Date().toISOString() },
          { status: 201 },
        )
      }),
      http.delete('/api/app-passwords/:id', ({ params }) => {
        revoked = String(params.id)
        passwords.splice(
          passwords.findIndex((item) => item.id === params.id),
          1,
        )
        return new HttpResponse(null, { status: 204 })
      }),
      http.get('/api/account/player-preferences', () => HttpResponse.json({ defaultPlayer: 'web' })),
      http.put('/api/account/player-preferences', async ({ request }) => {
        const body = (await request.json()) as { defaultPlayer: string }
        defaultPlayer = body
        return HttpResponse.json(body)
      }),
    )
    serveAccount()
    const writeText = vi.fn(async () => undefined)
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true })
    renderApp('/settings', { role: 'user' })

    const players = await screen.findByRole('region', { name: 'Players' })
    const address = within(players).getByLabelText('Server address')
    expect(address).toHaveValue(`${window.location.origin}/jellyfin`)
    fireEvent.click(within(address.parentElement as HTMLElement).getByRole('button', { name: 'Copy' }))
    await waitFor(() => expect(writeText).toHaveBeenCalledWith(`${window.location.origin}/jellyfin`))

    expect(await within(players).findByText('Living room · Infuse')).toBeInTheDocument()
    expect(within(players).getByText('Used 3 days ago')).toBeInTheDocument()

    fireEvent.click(within(players).getByRole('button', { name: 'New' }))
    const dialog = await screen.findByRole('dialog', { name: 'New app password' })
    fireEvent.change(within(dialog).getByLabelText('App password name'), { target: { value: 'MacBook · IINA' } })
    fireEvent.click(within(dialog).getByRole('button', { name: 'Generate app password' }))
    const shown = await screen.findByRole('dialog', { name: /MacBook · IINA/ })
    expect(within(shown).getByLabelText('App passwords')).toHaveValue('abcd-efgh-ijkl')
    expect(created).toEqual({ name: 'MacBook · IINA' })
    fireEvent.click(within(shown).getByRole('button', { name: 'Done' }))
    expect(await within(players).findByText('MacBook · IINA')).toBeInTheDocument()

    const living = within(players).getByText('Living room · Infuse').closest('div')?.parentElement as HTMLElement
    fireEvent.click(within(living).getByRole('button', { name: 'Revoke' }))
    await waitFor(() => expect(revoked).toBe('ap-1'))
    await waitFor(() => expect(within(players).queryByText('Living room · Infuse')).toBeNull())

    const stremio = within(players).getByLabelText('Addon URL')
    await waitFor(() => expect(stremio).toHaveValue(stremioLink('first').manifestUrl))
    fireEvent.click(within(stremio.parentElement as HTMLElement).getByRole('button', { name: 'Copy' }))
    await waitFor(() => expect(writeText).toHaveBeenCalledWith(stremioLink('first').manifestUrl))

    const player = within(players).getByRole('group', { name: 'Default player on the web' })
    await waitFor(() => expect(within(player).getByRole('radio', { name: 'Browser' })).toBeChecked())
    fireEvent.click(within(player).getByRole('radio', { name: 'IINA' }))
    await waitFor(() => expect(defaultPlayer).toEqual({ defaultPlayer: 'iina' }))
  })
})

function stremioLink(token: string) {
  return {
    manifestUrl: `https://app.test/stremio/${token}/manifest.json`,
    installUrl: `stremio://app.test/stremio/${token}/manifest.json`,
  }
}

describe('system pages for regular users', () => {
  it('hides Downloaders and Storages and refuses their pages [spec: auth/admin-pages-hidden]', async () => {
    server.use(http.get('/api/*', () => HttpResponse.json({ items: [] })))

    for (const path of ['/admin/downloaders', '/admin/storages']) {
      const view = renderApp(path, { role: 'user' })
      await waitFor(() => expect(view.router.state.location.pathname).toBe('/'))
      const menu = screen.getByRole('list', { name: 'Main navigation' })
      expect(within(menu).queryByText('System')).toBeNull()
      expect(within(menu).queryByRole('link', { name: 'Downloaders' })).toBeNull()
      expect(within(menu).queryByRole('link', { name: 'Storages' })).toBeNull()
      expect(screen.queryByRole('heading', { level: 1, name: /Downloaders|Storages/ })).toBeNull()
      view.unmount()
    }
  })
})

describe('Settings › Imports', () => {
  const now = new Date().toISOString()
  const douban = {
    id: 'douban-1',
    kind: 'douban',
    displayName: 'saltbo',
    avatarUrl: null,
    externalAccountId: 'saltbo',
    authModes: ['profile'],
    capabilities: ['library.import'],
    status: 'connected',
    enabled: true,
    lastSyncedAt: now,
    lastError: null,
    lastResult: {
      capability: 'library.import',
      scanned: 540,
      imported: 0,
      saved: 0,
      watched: 0,
      unmatched: 0,
      pending: 1,
      remaining: 30,
    },
    requestPolicy: 'save',
    imported: { saved: 128, watched: 412 },
    createdAt: now,
    updatedAt: now,
  }
  const list = {
    id: 'list-1',
    provider: 'letterboxd',
    url: 'https://letterboxd.com/dave/list/best/',
    title: 'Best of the 2020s',
    frequency: 'daily',
    policy: 'request',
    itemCount: 100,
    inLibraryCount: 61,
    lastSyncedAt: now,
    lastError: null,
    lastResult: { scanned: 100, added: 0, requested: 0, unmatched: 0, pending: 4 },
    createdAt: now,
    updatedAt: now,
  }

  it('lists the sources with their policy, connects Trakt with a code and adds a list [spec: imports/settings]', async () => {
    const patches: unknown[] = []
    const added: unknown[] = []
    let traktChecks = 0
    serveAccount()
    server.use(
      http.get('/api/app-passwords', () => HttpResponse.json(pageOf([]))),
      http.get('/api/account/player-preferences', () => HttpResponse.json({ defaultPlayer: 'web' })),
      http.get('/api/stremio-addon', () => HttpResponse.json(stremioLink('first'))),
      http.get('/api/connectors', () => HttpResponse.json({ items: [douban] })),
      http.get('/api/connectors/providers', () =>
        HttpResponse.json({ items: [{ kind: 'trakt', authModes: ['device'], capabilities: ['library.import'] }] }),
      ),
      http.get('/api/import-lists', () => HttpResponse.json(pageOf([list]))),
      http.patch('/api/connectors/douban-1', async ({ request }) => {
        patches.push(await request.json())
        return HttpResponse.json({ ...douban, requestPolicy: 'request' })
      }),
      http.post('/api/trakt-logins', () =>
        HttpResponse.json(
          {
            id: 'login-1',
            status: 'pending',
            userCode: 'DEVICE01',
            verificationUrl: 'https://trakt.tv/activate',
            interval: 1,
            expiresAt: now,
            connector: null,
          },
          { status: 201 },
        ),
      ),
      http.get('/api/trakt-logins/login-1', () => {
        traktChecks += 1
        return HttpResponse.json({
          id: 'login-1',
          status: traktChecks > 1 ? 'connected' : 'pending',
          userCode: 'DEVICE01',
          verificationUrl: 'https://trakt.tv/activate',
          interval: 1,
          expiresAt: now,
          connector: null,
        })
      }),
      http.post('/api/import-lists', async ({ request }) => {
        added.push(await request.json())
        return HttpResponse.json({ ...list, id: 'list-2' }, { status: 201 })
      }),
    )
    renderApp('/settings#imports', { role: 'user' })

    const imports = (await screen.findByRole('heading', { level: 2, name: 'Imports' })).closest(
      'section',
    ) as HTMLElement
    expect(
      await within(imports).findByText(
        /128 wanted · 412 watched · 30 films still to come · 1 film still being matched, read again within the hour/,
      ),
    ).toBeInTheDocument()
    expect(within(imports).getByText('Letterboxd · Best of the 2020s')).toBeInTheDocument()
    expect(
      within(imports).getByText(
        /Synced daily · 61 in the library · 4 films still being matched, read again within the hour/,
      ),
    ).toBeInTheDocument()
    expect(within(imports).getByText('New titles: Request')).toBeInTheDocument()
    expect(within(imports).getByText('Trakt', { selector: 'b.block' })).toBeInTheDocument()
    expect(within(imports).getByText('List links')).toBeInTheDocument()

    const doubanPolicy = within(imports).getByRole('combobox', { name: 'New wanted titles from Douban' })
    expect(doubanPolicy).toHaveDisplayValue('Wanted: Save only')
    fireEvent.change(doubanPolicy, { target: { value: 'request' } })
    await waitFor(() => expect(patches).toEqual([{ requestPolicy: 'request' }]))

    const traktRow = within(imports).getByText('Trakt', { selector: 'b.block' }).closest('div')
      ?.parentElement as HTMLElement
    fireEvent.click(within(traktRow).getByRole('button', { name: 'Connect' }))
    const dialog = await screen.findByRole('dialog', { name: 'Connect Trakt' })
    expect(await within(dialog).findByText('DEVICE01')).toBeInTheDocument()
    expect(within(dialog).getByRole('link', { name: 'Open Trakt' })).toHaveAttribute(
      'href',
      'https://trakt.tv/activate',
    )
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Connect Trakt' })).toBeNull(), { timeout: 5000 })

    fireEvent.click(within(imports).getByRole('button', { name: 'Add list' }))
    const add = await screen.findByRole('dialog', { name: 'Add a list' })
    expect(within(add).getByText(/For an IMDb list, import it into MDBList first/)).toBeInTheDocument()
    fireEvent.change(within(add).getByLabelText('List link'), {
      target: { value: 'https://www.imdb.com/list/ls055592025/' },
    })
    expect(within(add).getByRole('status')).toHaveTextContent('Airtrove does not read IMDb directly')
    expect(within(add).getByRole('button', { name: 'Add list' })).toBeDisabled()
    fireEvent.submit(within(add).getByLabelText('List link').closest('form') as HTMLFormElement)
    expect(added).toEqual([])
    fireEvent.change(within(add).getByLabelText('List link'), {
      target: { value: 'https://mdblist.com/lists/someone/best' },
    })
    fireEvent.click(within(add).getByRole('radio', { name: 'Weekly' }))
    fireEvent.click(within(add).getByRole('radio', { name: 'Request' }))
    fireEvent.click(within(add).getByRole('button', { name: 'Add list' }))
    await waitFor(() =>
      expect(added).toEqual([
        { url: 'https://mdblist.com/lists/someone/best', frequency: 'weekly', policy: 'request' },
      ]),
    )
  })

  function serveImportSettings() {
    serveAccount()
    server.use(
      http.get('/api/app-passwords', () => HttpResponse.json(pageOf([]))),
      http.get('/api/stremio-addon', () => HttpResponse.json(stremioLink('first'))),
      http.get('/api/connectors', () => HttpResponse.json({ items: [] })),
      http.get('/api/connectors/providers', () => HttpResponse.json({ items: [] })),
    )
  }

  it('updates a new list when the first sync finishes [spec: imports/list-first-result]', async () => {
    serveImportSettings()
    const pending = { ...list, title: 'Best', lastSyncedAt: null }
    let lists: Array<typeof list | typeof pending> = []
    server.use(
      http.get('/api/import-lists', () => HttpResponse.json(pageOf(lists))),
      http.post('/api/import-lists', () => {
        lists = [pending]
        return HttpResponse.json(pending, { status: 201 })
      }),
    )
    renderApp('/settings#imports', { role: 'user' })

    fireEvent.click(await screen.findByRole('button', { name: 'Add list' }))
    const dialog = await screen.findByRole('dialog', { name: 'Add a list' })
    fireEvent.change(within(dialog).getByLabelText('List link'), { target: { value: list.url } })
    fireEvent.click(within(dialog).getByRole('button', { name: 'Add list' }))
    expect(await screen.findByText(/Reading the list…/)).toBeInTheDocument()
    lists = [list]
    expect(await screen.findByText('Letterboxd · Best of the 2020s', {}, { timeout: 1600 })).toBeInTheDocument()
  })

  it('shows a manual sync failure over the previous result [spec: imports/list-manual-result]', async () => {
    serveImportSettings()
    const error = 'The source could not be read.'
    let listError: string | null = null
    let syncRead = false
    const job = {
      id: 'sync-1',
      importListId: list.id,
      status: 'queued',
      error: null,
      createdAt: now,
      startedAt: null,
      completedAt: null,
    }
    server.use(
      http.get('/api/import-lists', () => HttpResponse.json(pageOf([{ ...list, lastError: listError }]))),
      http.post('/api/import-lists/list-1/syncs', () => HttpResponse.json(job, { status: 201 })),
      http.get('/api/import-lists/list-1/syncs/sync-1', () => {
        syncRead = true
        return HttpResponse.json(
          listError ? { ...job, status: 'failed', error: listError, startedAt: now, completedAt: now } : job,
        )
      }),
    )
    renderApp('/settings#imports', { role: 'user' })

    const title = await screen.findByText('Letterboxd · Best of the 2020s')
    const row = title.parentElement?.parentElement as HTMLElement
    fireEvent.click(within(row).getByRole('button', { name: 'Settings' }))
    const dialog = await screen.findByRole('dialog', { name: list.title })
    fireEvent.click(within(dialog).getByRole('button', { name: 'Sync now' }))
    await waitFor(() => expect(syncRead).toBe(true))
    listError = error
    expect(await within(row).findByText(error, {}, { timeout: 1600 })).toBeInTheDocument()
  })

  it('asks before removing a list and says what happens to its saved titles and requests [spec: imports/remove-list-confirms]', async () => {
    serveImportSettings()
    let lists = [list]
    const deletes: string[] = []
    server.use(
      http.get('/api/import-lists', () => HttpResponse.json(pageOf(lists))),
      http.delete('/api/import-lists/list-1', () => {
        deletes.push('list-1')
        lists = []
        return new HttpResponse(null, { status: 204 })
      }),
    )
    renderApp('/settings#imports', { role: 'user' })

    const title = await screen.findByText('Letterboxd · Best of the 2020s')
    const row = title.parentElement?.parentElement as HTMLElement
    fireEvent.click(within(row).getByRole('button', { name: 'Settings' }))
    const settings = await screen.findByRole('dialog', { name: list.title })
    fireEvent.click(within(settings).getByRole('button', { name: 'Stop syncing' }))

    const confirm = await screen.findByRole('dialog', { name: 'Stop syncing “Best of the 2020s”?' })
    expect(
      within(confirm).getByText(
        'The list is removed from Imports, and the titles it saved stay on your list. Requests it made that have not started downloading are withdrawn, unless another follow or list of yours also asks for them.',
      ),
    ).toBeInTheDocument()
    expect(deletes).toEqual([])
    fireEvent.click(within(confirm).getByRole('button', { name: 'Cancel' }))
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Stop syncing “Best of the 2020s”?' })).toBeNull())
    expect(deletes).toEqual([])

    fireEvent.click(within(settings).getByRole('button', { name: 'Stop syncing' }))
    const again = await screen.findByRole('dialog', { name: 'Stop syncing “Best of the 2020s”?' })
    fireEvent.click(within(again).getByRole('button', { name: 'Stop syncing' }))
    await waitFor(() => expect(deletes).toEqual(['list-1']))
    await waitFor(() => expect(screen.queryByText('Letterboxd · Best of the 2020s')).toBeNull())
  })

  it('keeps the list and shows the error when removing it fails', async () => {
    serveImportSettings()
    server.use(
      http.get('/api/import-lists', () => HttpResponse.json(pageOf([list]))),
      http.delete('/api/import-lists/list-1', () =>
        HttpResponse.json(
          {
            type: 'https://app.test/problems/server-error',
            title: 'Server error',
            status: 500,
            detail: 'Could not remove the list.',
          },
          { status: 500, headers: { 'content-type': 'application/problem+json' } },
        ),
      ),
    )
    const rejections: unknown[] = []
    const onRejection = (reason: unknown) => rejections.push(reason)
    process.on('unhandledRejection', onRejection)
    try {
      renderApp('/settings#imports', { role: 'user' })
      const title = await screen.findByText('Letterboxd · Best of the 2020s')
      const row = title.parentElement?.parentElement as HTMLElement
      fireEvent.click(within(row).getByRole('button', { name: 'Settings' }))
      const settings = await screen.findByRole('dialog', { name: list.title })
      fireEvent.click(within(settings).getByRole('button', { name: 'Stop syncing' }))
      const confirm = await screen.findByRole('dialog', { name: 'Stop syncing “Best of the 2020s”?' })
      fireEvent.click(within(confirm).getByRole('button', { name: 'Stop syncing' }))
      expect(await screen.findByText('Could not remove the list.')).toBeInTheDocument()
      expect(screen.getByText('Letterboxd · Best of the 2020s')).toBeInTheDocument()
      expect(screen.getByRole('dialog', { name: 'Stop syncing “Best of the 2020s”?' })).toBeInTheDocument()
      await new Promise((resolve) => setTimeout(resolve, 0))
      expect(rejections).toEqual([])
    } finally {
      process.off('unhandledRejection', onRejection)
    }
  })

  it('asks before removing a list in Chinese too', async () => {
    serveImportSettings()
    server.use(http.get('/api/import-lists', () => HttpResponse.json(pageOf([list]))))
    window.localStorage.setItem('language', 'zh-CN')
    await i18n.changeLanguage('zh-CN')
    try {
      renderApp('/settings#imports', { role: 'user' })
      const title = await screen.findByText('Letterboxd · Best of the 2020s')
      const row = title.parentElement?.parentElement as HTMLElement
      fireEvent.click(within(row).getByRole('button', { name: '设置' }))
      const settings = await screen.findByRole('dialog', { name: list.title })
      fireEvent.click(within(settings).getByRole('button', { name: '停止同步' }))
      const confirm = await screen.findByRole('dialog', { name: '停止同步“Best of the 2020s”？' })
      expect(
        within(confirm).getByText(
          '这个片单会从导入里移除，它保存过的片子仍留在你的清单里。它发起的、还没开始下载的请求会一并撤回；你的其他关注或片单也想要的会保留。',
        ),
      ).toBeInTheDocument()
    } finally {
      window.localStorage.removeItem('language')
      await i18n.changeLanguage('en-US')
    }
  })

  it('links a NetEase Cloud Music profile by link, id or nickname with no sign-in, and chooses its playlists [spec: imports/music-profile-link]', async () => {
    const me = {
      platform: 'netease',
      profileId: '32953014',
      displayName: 'Listener',
      avatarUrl: 'https://p1.music.126.net/listener.jpg',
    }
    const netease = {
      ...douban,
      id: 'netease-1',
      kind: 'netease',
      displayName: me.displayName,
      avatarUrl: me.avatarUrl,
      externalAccountId: me.profileId,
      capabilities: ['music.playlists.read'],
      lastResult: { capability: 'music.playlists.read', playlists: 2, selectedPlaylists: 0, tracks: 0 },
      requestPolicy: null,
      imported: null,
    }
    const playlist = (id: string, title: string) => ({
      id,
      kind: 'playlist',
      provider: 'netease',
      externalId: id,
      title,
      description: null,
      coverUrl: null,
      ownerName: 'Listener',
      trackCount: 12,
      libraryAddedAt: null,
      remoteUpdatedAt: null,
      lastSyncedAt: null,
      createdAt: now,
      updatedAt: now,
    })
    const searches: string[] = []
    const linked: unknown[] = []
    const selections: unknown[] = []
    let connectors: unknown[] = []
    serveAccount()
    server.use(
      http.get('/api/app-passwords', () => HttpResponse.json(pageOf([]))),
      http.get('/api/account/player-preferences', () => HttpResponse.json({ defaultPlayer: 'web' })),
      http.get('/api/stremio-addon', () => HttpResponse.json(stremioLink('first'))),
      http.get('/api/connectors', () => HttpResponse.json({ items: connectors })),
      http.get('/api/connectors/providers', () => HttpResponse.json({ items: [] })),
      http.get('/api/import-lists', () => HttpResponse.json(pageOf([]))),
      http.get('/api/music-profiles', ({ request }) => {
        const url = new URL(request.url)
        expect(url.searchParams.get('platform')).toBe('netease')
        const q = url.searchParams.get('q') ?? ''
        searches.push(q)
        if (q === 'nobody') return HttpResponse.json({ items: [] })
        if (q === 'Listener')
          return HttpResponse.json({
            items: [me, { ...me, profileId: '2', displayName: 'Listener Two', avatarUrl: null }],
          })
        return HttpResponse.json({ items: [me] })
      }),
      http.post('/api/connectors', async ({ request }) => {
        linked.push(await request.json())
        connectors = [netease]
        return HttpResponse.json(netease, { status: 201 })
      }),
      http.get('/api/connectors/netease-1/playlists', () =>
        HttpResponse.json(pageOf([playlist('playlist-1', 'Morning'), playlist('playlist-2', 'Evening')])),
      ),
      http.put('/api/connectors/netease-1/playlist-selection', async ({ request }) => {
        selections.push(await request.json())
        return HttpResponse.json({
          selectedPlaylistIds: ['playlist-1'],
          links: { syncJob: '/api/connector-sync-jobs/1' },
        })
      }),
    )
    renderApp('/settings#imports', { role: 'user' })

    const imports = (await screen.findByRole('heading', { level: 2, name: 'Imports' })).closest(
      'section',
    ) as HTMLElement
    const row = (await within(imports).findByText('Netease Cloud Music', { selector: 'b.block' })).closest('div')
      ?.parentElement as HTMLElement
    expect(within(row).getByText('Link your public profile and choose playlists to sync.')).toBeInTheDocument()
    fireEvent.click(within(row).getByRole('button', { name: 'Connect' }))
    const dialog = await screen.findByRole('dialog', { name: 'Netease Cloud Music' })
    expect(within(dialog).queryByText(/QR code|Phone number/)).toBeNull()
    expect(within(dialog).getByText(/make it public in Netease Cloud Music first/)).toBeInTheDocument()

    const query = within(dialog).getByLabelText('Profile link, user ID or nickname')
    const find = async (value: string) => {
      fireEvent.change(query, { target: { value } })
      fireEvent.click(within(dialog).getByRole('button', { name: 'Find' }))
      await waitFor(() => expect(searches.at(-1)).toBe(value))
    }
    await find('nobody')
    expect(await within(dialog).findByText(/No profile found/)).toBeInTheDocument()
    await find('https://music.163.com/#/user/home?id=32953014')
    expect(await within(dialog).findByRole('button', { name: 'Link Listener' })).toBeInTheDocument()
    await find('32953014')
    await find('Listener')
    const results = await within(dialog).findByRole('list', { name: 'Profiles found' })
    await waitFor(() => expect(within(results).getAllByRole('listitem')).toHaveLength(2))
    expect(within(results).getByRole('img', { name: 'Listener' })).toHaveAttribute('src', me.avatarUrl)
    expect(within(results).getByText('User ID 2')).toBeInTheDocument()
    fireEvent.click(within(results).getByRole('button', { name: 'Link Listener' }))
    await waitFor(() => expect(linked).toEqual([{ kind: 'netease', profileId: '32953014' }]))

    expect(await within(dialog).findByText('User ID 32953014')).toBeInTheDocument()
    expect(within(dialog).getByRole('img', { name: 'Listener' })).toHaveAttribute('src', me.avatarUrl)
    expect(within(dialog).getByRole('button', { name: 'Change profile' })).toBeInTheDocument()
    expect(within(dialog).getByText(/make it public in Netease Cloud Music first/)).toBeInTheDocument()
    fireEvent.click(await within(dialog).findByRole('switch', { name: 'Sync Morning' }))
    fireEvent.click(within(dialog).getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(selections).toEqual([{ selectedPlaylistIds: ['playlist-1'] }]))
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Netease Cloud Music' })).toBeNull())
    expect(await within(row).findByText(/Connected as Listener · 2 playlists/)).toBeInTheDocument()
  })

  it('says when the instance has no Trakt app', async () => {
    serveAccount()
    server.use(
      http.get('/api/app-passwords', () => HttpResponse.json(pageOf([]))),
      http.get('/api/account/player-preferences', () => HttpResponse.json({ defaultPlayer: 'web' })),
      http.get('/api/stremio-addon', () => HttpResponse.json(stremioLink('first'))),
      http.get('/api/connectors', () => HttpResponse.json({ items: [] })),
      http.get('/api/connectors/providers', () => HttpResponse.json({ items: [] })),
      http.get('/api/import-lists', () => HttpResponse.json(pageOf([]))),
    )
    renderApp('/settings#imports', { role: 'user' })
    expect(await screen.findByText(/The administrator has not set up a Trakt app/)).toBeInTheDocument()
  })
})

describe('Settings › Account › Language', () => {
  function serveLanguage() {
    const interfacePuts: unknown[] = []
    const displayPuts: unknown[] = []
    let display: string | null = null
    server.use(
      http.get('/api/connectors', () => HttpResponse.json({ items: [] })),
      http.get('/api/stremio-addon', () => HttpResponse.json(stremioLink('first'))),
      http.put('/api/account/interface-language', async ({ request }) => {
        const body = (await request.json()) as { language: string | null }
        interfacePuts.push(body)
        return HttpResponse.json(body)
      }),
      http.get('/api/account/metadata-preferences', () => HttpResponse.json({ language: display })),
      http.put('/api/account/metadata-preferences', async ({ request }) => {
        const body = (await request.json()) as { language: string | null }
        displayPuts.push(body)
        display = body.language
        return HttpResponse.json(body)
      }),
    )
    serveAccount()
    return { interfacePuts, displayPuts }
  }

  function member(interfaceLanguage: string | null) {
    return {
      user: {
        id: 'user-1',
        name: 'Test User',
        email: null,
        image: null,
        role: 'user',
        mustChangePassword: false,
        interfaceLanguage,
      },
      passwordReset: 'administrator',
    }
  }

  it('saves the interface language on the account, and Browser goes back to the browser’s language [spec: languages/interface-chosen]', async () => {
    const { interfacePuts } = serveLanguage()
    renderApp('/settings', { session: member(null) })

    const group = await screen.findByRole('group', { name: 'Interface language' })
    expect(within(group).getByRole('radio', { name: 'Browser' })).toBeChecked()
    fireEvent.click(within(group).getByRole('radio', { name: '中文' }))
    await waitFor(() => expect(interfacePuts).toEqual([{ language: 'zh-CN' }]))
    const chinese = await screen.findByRole('group', { name: '界面语言' })
    expect(within(chinese).getByRole('radio', { name: '中文' })).toBeChecked()
    expect(document.documentElement.lang).toBe('zh-CN')
    expect(window.localStorage.getItem('language')).toBe('zh-CN')

    fireEvent.click(within(chinese).getByRole('radio', { name: '跟随浏览器' }))
    await waitFor(() => expect(interfacePuts).toEqual([{ language: 'zh-CN' }, { language: null }]))
    const english = await screen.findByRole('group', { name: 'Interface language' })
    expect(within(english).getByRole('radio', { name: 'Browser' })).toBeChecked()
    expect(window.localStorage.getItem('language')).toBeNull()
  })

  it('opens in the account’s language on a device that never chose one', async () => {
    serveLanguage()
    renderApp('/settings', { session: member('zh-CN') })

    const group = await screen.findByRole('group', { name: '界面语言' })
    expect(within(group).getByRole('radio', { name: '中文' })).toBeChecked()
    expect(window.localStorage.getItem('language')).toBe('zh-CN')
  })

  it('keeps the language picked before signing in as the account’s choice', async () => {
    window.localStorage.setItem('language', 'zh-CN')
    const { interfacePuts } = serveLanguage()
    renderApp('/settings', { session: member(null) })

    expect(await screen.findByRole('group', { name: '界面语言' })).toBeInTheDocument()
    await waitFor(() => expect(interfacePuts).toEqual([{ language: 'zh-CN' }]))
  })

  it('defers the sign-in language write until the initial password has been replaced', async () => {
    window.localStorage.setItem('language', 'en-US')
    const { interfacePuts } = serveLanguage()
    const session = member(null)
    session.user.mustChangePassword = true
    server.use(
      http.post('/auth/password/choose', () => {
        session.user.mustChangePassword = false
        return new HttpResponse(null, { status: 204 })
      }),
    )
    renderApp('/settings', { session: () => session })

    await screen.findByRole('heading', { name: 'Choose a password of your own' })
    expect(interfacePuts).toEqual([])
    fireEvent.change(screen.getByLabelText('New password'), { target: { value: 'different-password' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save and continue' }))
    await screen.findByRole('group', { name: 'Interface language' })
    await waitFor(() => expect(interfacePuts).toEqual([{ language: 'en-US' }]))
  })

  it('sets the display language of titles apart from the interface language [spec: languages/display-apart-from-interface]', async () => {
    const { displayPuts, interfacePuts } = serveLanguage()
    renderApp('/settings', { session: member(null) })

    const group = await screen.findByRole('group', { name: 'Display language' })
    await waitFor(() => expect(within(group).getByRole('radio', { name: 'Default' })).toBeChecked())
    fireEvent.click(within(group).getByRole('radio', { name: 'Original' }))
    await waitFor(() => expect(displayPuts).toEqual([{ language: 'original' }]))
    await waitFor(() => expect(within(group).getByRole('radio', { name: 'Original' })).toBeChecked())
    expect(interfacePuts).toEqual([])
    expect(screen.getByRole('group', { name: 'Interface language' })).toBeInTheDocument()
  })
})
