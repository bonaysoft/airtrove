import type {
  MetadataSample,
  SubtitleCoverage,
  SubtitleMissingItem,
  SubtitlePreferences,
  SubtitleSource,
} from '@shared/types/library'
import type { AppRuntimeConfig, MediaSourceSummary, MetadataAddon, MetadataPreferences } from '@shared/types/metadata'
import { fireEvent, screen, waitFor, within } from '@testing-library/react'
import { HttpResponse, http } from 'msw'
import { describe, expect, it } from 'vitest'
import { server } from '@/test/msw'
import { renderApp } from '@/test/render-app'

const tmdbSource: MediaSourceSummary = {
  id: 'media-source-1',
  description: 'TMDB',
  kind: 'tmdb',
  connection: 'proxy',
  enabled: true,
  healthStatus: 'unknown',
  healthMessage: null,
  healthCheckedAt: null,
  createdAt: '2026-06-01T00:00:00.000Z',
  updatedAt: '2026-06-01T00:00:00.000Z',
}

const runtimeConfig: AppRuntimeConfig = {
  tmdb: { connection: 'proxy', proxyAvailable: true, configured: true, language: 'en-US' },
}

const addons: MetadataAddon[] = [
  {
    id: 'omdb',
    enabled: false,
    takesKey: true,
    switchable: true,
    available: true,
    requiresKey: true,
    servedByAirMeta: false,
    connection: null,
    keyHint: null,
    updatedAt: null,
  },
  {
    id: 'fanart',
    enabled: false,
    takesKey: true,
    switchable: true,
    available: true,
    requiresKey: true,
    servedByAirMeta: false,
    connection: null,
    keyHint: null,
    updatedAt: null,
  },
  {
    id: 'mdblist',
    enabled: true,
    takesKey: true,
    switchable: true,
    available: true,
    requiresKey: false,
    servedByAirMeta: true,
    connection: 'proxy',
    keyHint: null,
    updatedAt: null,
  },
  {
    id: 'bangumi',
    enabled: true,
    takesKey: false,
    switchable: true,
    available: true,
    requiresKey: false,
    servedByAirMeta: false,
    connection: 'direct',
    keyHint: null,
    updatedAt: null,
  },
  {
    id: 'airmeta',
    enabled: true,
    takesKey: false,
    switchable: false,
    available: true,
    requiresKey: false,
    servedByAirMeta: true,
    connection: 'direct',
    keyHint: null,
    updatedAt: null,
  },
  {
    id: 'tvmaze',
    enabled: true,
    takesKey: false,
    switchable: false,
    available: true,
    requiresKey: false,
    servedByAirMeta: true,
    connection: 'proxy',
    keyHint: null,
    updatedAt: null,
  },
  {
    id: 'anizip',
    enabled: false,
    takesKey: false,
    switchable: false,
    available: false,
    requiresKey: false,
    servedByAirMeta: false,
    connection: null,
    keyHint: null,
    updatedAt: null,
  },
]

const preferences: MetadataPreferences = {
  language: null,
  localizedArtwork: true,
  refreshInterval: 'weekly',
  lastRefreshedAt: null,
  refreshRequestedAt: null,
}

function sampleFor(provider: string): MetadataSample {
  return {
    ok: true,
    provider: provider as MetadataSample['provider'],
    title: `${provider} sample`,
    subtitle: null,
    imageUrl: null,
    imageShape: 'poster',
    connection: 'proxy',
    language: 'en-US',
    latencyMs: 120,
  }
}

const sources: SubtitleSource[] = [
  {
    id: 'assrt',
    enabled: true,
    configured: true,
    username: null,
    status: 'ok',
    message: null,
    resetAt: null,
    foundThisWeek: 38,
  },
  {
    id: 'opensubtitles',
    enabled: false,
    configured: false,
    username: null,
    status: null,
    message: null,
    resetAt: null,
    foundThisWeek: 0,
  },
]

function useSourcesApi(overrides: { config?: AppRuntimeConfig; samples?: (provider: string) => MetadataSample } = {}) {
  let config = overrides.config ?? runtimeConfig
  const patches: unknown[] = []
  const sourcePatches: unknown[] = []
  server.use(
    http.get('/api/config', () => HttpResponse.json(config)),
    http.get('/api/media-sources', () => HttpResponse.json({ items: [tmdbSource] })),
    http.get('/api/media-sources/:id', () => HttpResponse.json({ ...tmdbSource, credentials: {}, options: {} })),
    http.patch('/api/media-sources/:id', async ({ request }) => {
      const body = (await request.json()) as { connection: 'proxy' | 'direct' }
      patches.push(body)
      config = { ...config, tmdb: { ...config.tmdb, connection: body.connection } }
      return HttpResponse.json({ ...tmdbSource, connection: body.connection })
    }),
    http.get('/api/metadata/addons', () => HttpResponse.json({ items: addons })),
    http.get('/api/metadata/samples/:provider', ({ params }) =>
      HttpResponse.json((overrides.samples ?? sampleFor)(String(params.provider))),
    ),
    http.get('/api/metadata/preferences', () => HttpResponse.json(preferences)),
    http.get('/api/metadata/subtitles/sources', () => HttpResponse.json({ items: sources })),
    http.patch('/api/metadata/subtitles/sources/:id', async ({ request, params }) => {
      sourcePatches.push({ id: params.id, ...((await request.json()) as object) })
      return HttpResponse.json(sources[1])
    }),
  )
  return { patches, sourcePatches }
}

describe('MediaSourcesPage', () => {
  it('offers the proxy connection only for providers the cloud lists [spec: metadata/proxy-only-when-listed]', async () => {
    useSourcesApi()
    renderApp('/admin/media-sources')

    const tmdb = await screen.findByRole('article', { name: 'TMDB' })
    fireEvent.click(await within(tmdb).findByRole('button', { name: 'How TMDB is read: Proxy' }))
    const dialog = await screen.findByRole('dialog', { name: 'Where TMDB is read from' })
    expect(within(dialog).getByRole('radio', { name: /^Proxy/ })).toBeChecked()
    expect(within(dialog).getByRole('radio', { name: /^Direct/ })).toBeEnabled()
    fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }))
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())

    expect(screen.queryByRole('article', { name: 'MusicBrainz' })).not.toBeInTheDocument()
    expect(screen.queryByRole('article', { name: 'Open Library' })).not.toBeInTheDocument()
  })

  it('reads a sample through each source and reads it again after the connection changes, showing why a read failed [spec: metadata/source-sample]', async () => {
    let reads = 0
    const { patches } = useSourcesApi({
      samples: (provider) => {
        if (provider !== 'tmdb') return sampleFor(provider)
        reads += 1
        return reads === 1
          ? sampleFor('tmdb')
          : { ok: false, provider: 'tmdb', message: 'TMDB API key is not valid.', latencyMs: 3 }
      },
    })
    renderApp('/admin/media-sources')

    const tmdb = await screen.findByRole('article', { name: 'TMDB' })
    expect(await within(tmdb).findByText('tmdb sample')).toBeInTheDocument()
    expect(within(tmdb).getByText(/Just read through the AirMeta proxy · English/)).toBeInTheDocument()
    expect(within(tmdb).getByText(/· 120 ms/)).toBeInTheDocument()

    fireEvent.click(within(tmdb).getByRole('button', { name: 'How TMDB is read: Proxy' }))
    const dialog = await screen.findByRole('dialog', { name: 'Where TMDB is read from' })
    fireEvent.click(within(dialog).getByRole('radio', { name: /^Direct/ }))
    expect(within(dialog).getByRole('link', { name: 'Get a key' })).toHaveAttribute(
      'href',
      'https://www.themoviedb.org/settings/api',
    )
    expect(within(dialog).getByRole('button', { name: 'Save' })).toBeDisabled()
    fireEvent.change(within(dialog).getByLabelText('TMDB API key'), { target: { value: 'tmdb-key' } })
    fireEvent.click(within(dialog).getByRole('button', { name: 'Save' }))

    expect(await within(tmdb).findByText('TMDB API key is not valid.')).toBeInTheDocument()
    expect(within(tmdb).getByText('Failing')).toBeInTheDocument()
    expect(patches).toEqual([
      expect.objectContaining({
        kind: 'tmdb',
        connection: 'direct',
        credentials: { apiKey: 'tmdb-key' },
        options: { connection: 'direct' },
      }),
    ])
  })

  it('asks for the key when a source that needs one is turned on, and turns it on with the key [spec: metadata/key-asked-on-enable]', async () => {
    useSourcesApi()
    const saved: unknown[] = []
    server.use(
      http.patch('/api/metadata/addons/:id', async ({ request, params }) => {
        saved.push({ id: params.id, ...((await request.json()) as object) })
        return HttpResponse.json({ ...addons[0], enabled: true, keyHint: 'cdef' })
      }),
    )
    renderApp('/admin/media-sources')

    const omdb = await screen.findByRole('article', { name: 'OMDb' })
    expect(await within(omdb).findByRole('button', { name: 'How OMDb is read: Not set up' })).toBeInTheDocument()
    expect(within(omdb).getByText('Off')).toBeInTheDocument()
    fireEvent.click(within(omdb).getByRole('switch', { name: 'Turn on OMDb' }))
    const dialog = await screen.findByRole('dialog', { name: 'OMDb API key' })
    expect(saved).toEqual([])
    expect(within(dialog).getByRole('link', { name: 'Get a key' })).toHaveAttribute(
      'href',
      'https://www.omdbapi.com/apikey.aspx',
    )
    expect(within(dialog).queryByRole('button', { name: 'Remove key' })).not.toBeInTheDocument()
    expect(within(dialog).getByRole('button', { name: 'Save' })).toBeDisabled()
    fireEvent.change(within(dialog).getByLabelText('OMDb API key'), { target: { value: 'abcdef' } })
    fireEvent.click(within(dialog).getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(saved).toEqual([{ id: 'omdb', apiKey: 'abcdef', enabled: true }]))
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
  })

  it("offers an add-on AirMeta serves without a key, and takes the administrator's own key as optional", async () => {
    useSourcesApi()
    renderApp('/admin/media-sources')

    const mdblist = await screen.findByRole('article', { name: 'MDBList' })
    await waitFor(() =>
      expect(within(mdblist).getByRole('switch', { name: 'Turn on MDBList' })).not.toHaveAttribute(
        'aria-disabled',
        'true',
      ),
    )
    fireEvent.click(within(mdblist).getByRole('button', { name: 'How MDBList is read: Proxy' }))
    const dialog = await screen.findByRole('dialog', { name: 'Where MDBList is read from' })
    expect(within(dialog).getByRole('radio', { name: /^Proxy/ })).toBeChecked()
    expect(within(dialog).getByRole('radio', { name: /^Direct/ })).toBeEnabled()
  })

  it('keeps every source in one list, AirMeta first and then the required sources [spec: metadata/sources-one-list]', async () => {
    useSourcesApi()
    renderApp('/admin/media-sources')

    await screen.findByRole('article', { name: 'Bangumi' })
    expect(screen.getAllByRole('article').map((item) => item.getAttribute('aria-label'))).toEqual([
      'AirMeta',
      'TMDB',
      'Bangumi',
      'fanart.tv',
      'TVmaze',
      'ani.zip',
      '伪射手（assrt.net）',
      'OpenSubtitles',
      'OMDb',
      'MDBList',
    ])
    expect(screen.queryByRole('heading', { name: 'Extra sources' })).not.toBeInTheDocument()
  })

  it('uses a dark backing for the transparent Fanart title logo', async () => {
    const imageUrl = 'https://images.example.test/title-logo.png'
    useSourcesApi({
      samples: (provider) =>
        provider === 'fanart' ? { ...sampleFor(provider), imageUrl, imageShape: 'logo' } : sampleFor(provider),
    })
    server.use(
      http.get('/api/library/music/favorites', () => new HttpResponse(null, { status: 404 })),
      http.get('/api/metadata/addons', () =>
        HttpResponse.json({
          items: addons.map((addon) => (addon.id === 'fanart' ? { ...addon, enabled: true, keyHint: 'test' } : addon)),
        }),
      ),
    )
    renderApp('/admin/media-sources')

    const fanart = await screen.findByRole('article', { name: 'fanart.tv' })
    expect(await within(fanart).findByText('Title logo')).toBeVisible()
    const logo = within(fanart).getByRole('presentation')
    expect(logo).toHaveAttribute('src', imageUrl)
    expect(logo).toHaveAttribute('data-theme', 'dark')
    expect(logo).toHaveClass('bg-ground-raise')
  })

  it('lists every outside source, the ones without credentials always on, and one AirMeta does not serve as unavailable', async () => {
    useSourcesApi()
    renderApp('/admin/media-sources')

    const airmeta = await screen.findByRole('article', { name: 'AirMeta' })
    expect(await within(airmeta).findByRole('button', { name: 'How AirMeta is read: Direct' })).toBeDisabled()
    expect(within(airmeta).queryByRole('switch')).toBeNull()
    expect(within(airmeta).getByText(/Music and book charts/)).toBeInTheDocument()

    const anizip = screen.getByRole('article', { name: 'ani.zip' })
    expect(within(anizip).getByText('Not served by AirMeta now')).toBeInTheDocument()
    expect(
      within(anizip).getByRole('switch', { name: 'ani.zip needs no credentials and is always on' }),
    ).toHaveAttribute('aria-disabled', 'true')
  })

  it('says what ani.zip is for', async () => {
    useSourcesApi()
    renderApp('/admin/media-sources')

    const anizip = await screen.findByRole('article', { name: 'ani.zip' })
    expect(
      within(anizip).getByText(
        'Recognizes anime by romaji and other titles, and places episodes numbered from the start by season',
      ),
    ).toBeInTheDocument()
  })

  it('lists the subtitle sources with the others, and asks for credentials when one is turned on [spec: metadata/key-asked-on-enable]', async () => {
    const { sourcePatches } = useSourcesApi()
    renderApp('/admin/media-sources')

    const assrt = await screen.findByRole('article', { name: '伪射手（assrt.net）' })
    expect(await within(assrt).findByText('38 subtitles found this week')).toBeInTheDocument()
    expect(within(assrt).getByText('Working')).toBeInTheDocument()
    const opensubtitles = screen.getByRole('article', { name: 'OpenSubtitles' })
    expect(within(opensubtitles).getByText('Off')).toBeInTheDocument()
    fireEvent.click(within(opensubtitles).getByRole('switch', { name: 'Turn on OpenSubtitles' }))
    const credentials = await screen.findByRole('dialog', { name: 'OpenSubtitles credentials' })
    expect(sourcePatches).toEqual([])
    expect(within(credentials).getByRole('button', { name: 'Save' })).toBeDisabled()
    fireEvent.change(within(credentials).getByLabelText(/API key/), { target: { value: 'os-key' } })
    fireEvent.change(within(credentials).getByLabelText('Username'), { target: { value: 'me' } })
    fireEvent.change(within(credentials).getByLabelText('Password'), { target: { value: 'pw' } })
    fireEvent.click(within(credentials).getByRole('button', { name: 'Save' }))
    await waitFor(() =>
      expect(sourcePatches).toEqual([
        { id: 'opensubtitles', apiKey: 'os-key', username: 'me', password: 'pw', enabled: true },
      ]),
    )
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
  })

  it('saves the display language and refresh interval on the Preferences tab', async () => {
    useSourcesApi()
    const patches: unknown[] = []
    server.use(
      http.patch('/api/metadata/preferences', async ({ request }) => {
        const body = (await request.json()) as Partial<MetadataPreferences>
        patches.push(body)
        return HttpResponse.json({ ...preferences, ...body })
      }),
    )
    renderApp('/admin/media-sources?tab=pref')

    expect(
      await screen.findByText(
        'Not set: each member sees their own interface language. Each member can change this in their own settings',
      ),
    ).toBeInTheDocument()
    expect(screen.getByText(/^Airing series refresh daily, everything else at this interval\./)).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'English' }))
    await waitFor(() => expect(screen.getByRole('button', { name: 'English' })).toHaveAttribute('aria-pressed', 'true'))
    expect(screen.getByText('Titles, overviews and posters in English first')).toBeInTheDocument()
    expect(
      screen.getByText(
        'The original language when there is no English. Each member can change this in their own settings',
      ),
    ).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Monthly' }))
    await waitFor(() => expect(patches).toEqual([{ language: 'en-US' }, { refreshInterval: 'monthly' }]))
    expect(screen.getByRole('link', { name: 'Preferences' })).toHaveAttribute('aria-current', 'page')
  })
})

describe('Admin › Metadata › Subtitles', () => {
  const subtitlePreferences: SubtitlePreferences = {
    primaryLanguage: 'zh-Hans',
    fallbackLanguage: 'zh-Hant',
    extraLanguage: 'en',
    preferBilingual: true,
    embeddedCounts: true,
    retryInterval: 'daily',
    retryDays: 30,
    autoSync: true,
    translation: { enabled: false, baseUrl: null, model: 'gpt-4o-mini', keyHint: null },
  }
  const missingItem: SubtitleMissingItem = {
    mediaFileId: 'file-1',
    mediaType: 'movie',
    tmdbId: 693134,
    title: 'Dune: Part Two',
    seasonNumber: null,
    episodeNumber: null,
    posterUrl: 'https://image.tmdb.org/t/p/w92/dune.jpg',
    machineTranslated: true,
    nextSearchAt: '2099-12-03T08:00:00.000Z',
  }

  function serveSubtitlesApi() {
    let prefs = structuredClone(subtitlePreferences)
    const patches: unknown[] = []
    let searches = 0
    server.use(
      http.get('/api/metadata/subtitles/preferences', () => HttpResponse.json(prefs)),
      http.patch('/api/metadata/subtitles/preferences', async ({ request }) => {
        const patch = (await request.json()) as Partial<SubtitlePreferences> & {
          translation?: Record<string, unknown>
        }
        patches.push(patch)
        prefs = {
          ...prefs,
          ...patch,
          translation: {
            ...prefs.translation,
            ...(patch.translation ?? {}),
            ...(patch.translation?.apiKey ? { keyHint: String(patch.translation.apiKey).slice(-4) } : {}),
          },
        } as SubtitlePreferences
        return HttpResponse.json(prefs)
      }),
      http.get('/api/metadata/subtitles/coverage', () =>
        HttpResponse.json({
          total: 1200,
          withChinese: 1104,
          external: 1148,
          embedded: 214,
          missing: 96,
          missingSample: [missingItem],
        } satisfies SubtitleCoverage),
      ),
      http.get('/api/metadata/subtitles/missing', () =>
        HttpResponse.json({
          items: [missingItem, { ...missingItem, mediaFileId: 'file-2', machineTranslated: false, nextSearchAt: null }],
          pagination: { page: 1, pageSize: 20, totalItems: 2, totalPages: 1 },
        }),
      ),
      http.post('/api/metadata/subtitles/searches', () => {
        searches++
        return HttpResponse.json(
          {
            id: '01900000-0000-7000-8000-000000000001',
            status: 'queued',
            trigger: 'manual',
            queuedAt: 1,
            startedAt: null,
            finishedAt: null,
            failure: null,
          },
          { status: 201 },
        )
      }),
    )
    return { patches, searches: () => searches }
  }

  it('shows the coverage and the missing titles, and changes the rules, timing and translation [spec: subtitles/coverage-shown]', async () => {
    const api = serveSubtitlesApi()
    renderApp('/admin/media-sources?tab=subs')

    expect(await screen.findByText('92%')).toBeInTheDocument()
    expect(screen.getByText('1,148')).toBeInTheDocument()
    expect(screen.getByText('214')).toBeInTheDocument()
    expect(screen.getByRole('link', { name: 'Subtitles' })).toHaveAttribute('aria-current', 'page')
    expect(screen.getByRole('img', { name: 'Dune: Part Two' })).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'See all 96' }))
    const dialog = await screen.findByRole('dialog')
    expect(await within(dialog).findByText('Machine')).toBeInTheDocument()
    expect(within(dialog).getByText('No longer looked for')).toBeInTheDocument()
    fireEvent.keyDown(dialog, { key: 'Escape' })

    fireEvent.click(screen.getByRole('button', { name: 'Look again for every missing one' }))
    await waitFor(() => expect(api.searches()).toBe(1))

    fireEvent.change(await screen.findByRole('combobox', { name: 'How long to keep looking' }), {
      target: { value: '0' },
    })
    fireEvent.change(screen.getByRole('combobox', { name: 'Fallback language' }), { target: { value: '' } })
    await waitFor(() => expect(api.patches).toEqual([{ retryDays: 0 }, { fallbackLanguage: null }]))

    fireEvent.click(screen.getByRole('switch', { name: 'Sync timings automatically' }))
    await waitFor(() => expect(api.patches).toContainEqual({ autoSync: false }))

    const translate = screen.getByRole('switch', { name: 'Machine translation' })
    expect(translate).toHaveAttribute('aria-disabled', 'true')
    fireEvent.change(screen.getByLabelText('API address'), { target: { value: 'https://llm.test/v1' } })
    fireEvent.blur(screen.getByLabelText('API address'))
    fireEvent.change(screen.getByLabelText('API key'), { target: { value: 'sk-test-1234' } })
    fireEvent.blur(screen.getByLabelText('API key'))
    await waitFor(() => expect(translate).not.toHaveAttribute('aria-disabled'))
    fireEvent.click(translate)
    await waitFor(() => expect(api.patches).toContainEqual({ translation: { enabled: true } }))
    expect(api.patches).toContainEqual({ translation: { baseUrl: 'https://llm.test/v1' } })
    expect(api.patches).toContainEqual({ translation: { apiKey: 'sk-test-1234' } })
  })
})
