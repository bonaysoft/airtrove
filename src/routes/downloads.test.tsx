import { DOWNLOAD_STATUSES } from '@shared/downloads'
import { fireEvent, screen, waitFor, within } from '@testing-library/react'
import { HttpResponse, http } from 'msw'
import { describe, expect, it } from 'vitest'
import i18n, { supportedLanguages } from '@/app/i18n'
import { server } from '@/test/msw'
import { renderApp } from '@/test/render-app'

function download(id: string, patch: Record<string, unknown>) {
  return {
    id,
    resourceRef: 'torrent-ref:v1:opaque',
    resourceKey: 'btih:sintel',
    downloaderId: 'downloader-1',
    downloaderName: 'Agent',
    downloaderKind: 'agent',
    storageId: 'storage-1',
    infoHash: null,
    managementSupported: false,
    monitoringSupported: false,
    submissionRecoverySupported: true,
    pollingRequired: false,
    sourceType: 'magnet',
    name: id,
    targetFolder: '',
    category: null,
    tags: [],
    status: 'running',
    stage: 'downloading',
    progress: {
      downloadedBytes: 10,
      storageUploadedBytes: 0,
      totalBytes: 100,
      downloadBps: 1,
      storageUploadBps: 0,
      connections: null,
      seeders: null,
    },
    result: null,
    error: null,
    failureCode: null,
    leftOutFiles: [],
    createdAt: '2026-12-01T00:00:00.000Z',
    updatedAt: '2026-12-01T00:00:00.000Z',
    completedAt: null,
    links: {},
    ...patch,
  }
}

function serveDownloads() {
  const items = [
    download('Sintel', {}),
    download('Sermon', { sourceType: 'http' }),
    download('Lost', { status: 'failed', stage: null }),
  ]
  server.use(
    http.get('/api/download-overview', () => {
      const count = (status?: string) => items.filter((item) => !status || item.status === status).length
      return HttpResponse.json({
        counts: {
          all: count(),
          running: count('running'),
          paused: count('paused'),
          completed: count('completed'),
          failed: count('failed'),
          canceled: count('canceled'),
        },
        downloadBps: items
          .filter((item) => item.status === 'running')
          .reduce((sum, item) => sum + item.progress.downloadBps, 0),
        storageUploadBps: 0,
      })
    }),
    http.get('/api/downloads', ({ request }) => {
      const status = new URL(request.url).searchParams.get('status')
      const listed = items.filter((item) => !status || item.status === status)
      return HttpResponse.json({
        items: listed,
        pagination: { page: 1, pageSize: 20, totalItems: listed.length, totalPages: 1 },
      })
    }),
    http.get('/api/downloads/Sintel/files', () =>
      HttpResponse.json({
        items: [
          {
            fileIdx: 0,
            path: 'Sintel/trailer.mp4',
            sizeBytes: 10,
            links: { stream: '/api/downloads/Sintel/files/0/stream' },
          },
          {
            fileIdx: 1,
            path: 'Sintel/Sintel.mp4',
            sizeBytes: 60,
            links: { stream: '/api/downloads/Sintel/files/1/stream' },
          },
        ],
      }),
    ),
  )
}

const WITHOUT_DOWNLOADER = {
  required: false,
  steps: {
    downloader: { done: false, hosted: false, selfHostedCount: 0 },
    indexer: { done: true, count: 1 },
    storage: { done: true, count: 1, healthyCount: 1 },
  },
}

describe('Downloads while no downloader is set up', () => {
  it('points an administrator to Admin › Downloads [spec: downloads/tasks/routing/none-set-up-shown]', async () => {
    server.use(http.get('/api/onboarding', () => HttpResponse.json(WITHOUT_DOWNLOADER)))
    renderApp('/downloads', { role: 'admin' })

    expect(await screen.findByText('No downloader is set up')).toBeVisible()
    expect(screen.getByRole('link', { name: 'Set up a downloader' })).toHaveAttribute('href', '/admin/downloaders')
  })
})

describe('playing a download', () => {
  it('offers Play on a running torrent and plays its largest file in the browser player', async () => {
    serveDownloads()
    const { router } = renderApp('/downloads')

    const play = await screen.findByRole('button', { name: 'Play Sintel' })
    expect(screen.queryByRole('button', { name: 'Play Sermon' })).toBeNull()
    expect(screen.queryByRole('button', { name: 'Play Lost' })).toBeNull()

    fireEvent.click(play)
    const dialog = await screen.findByRole('dialog')
    await waitFor(() =>
      expect(dialog.querySelector('video')?.getAttribute('src')).toBe('/api/downloads/Sintel/files/1/stream'),
    )
    expect(router.state.location.search).toBe('?play=Sintel')

    fireEvent.click(within(dialog).getByRole('button', { name: /trailer\.mp4/ }))
    await waitFor(() =>
      expect(dialog.querySelector('video')?.getAttribute('src')).toBe('/api/downloads/Sintel/files/0/stream'),
    )
    expect(router.state.location.search).toBe('?play=Sintel&file=0')
  })
})

describe('a download uploading to its storage', () => {
  it('shows the share uploaded, not the share downloaded [spec: downloads/tasks/progress/upload-share-shown]', async () => {
    const uploading = download('Sintel', {
      stage: 'uploading',
      progress: {
        downloadedBytes: 100,
        storageUploadedBytes: 40,
        totalBytes: 100,
        downloadBps: 0,
        storageUploadBps: 2048,
      },
    })
    server.use(
      http.get('/api/downloads', () =>
        HttpResponse.json({ items: [uploading], pagination: { page: 1, pageSize: 20, totalItems: 1, totalPages: 1 } }),
      ),
    )
    renderApp('/downloads')

    const row = await screen.findByRole('listitem', { name: 'Sintel' })
    expect(row).toHaveTextContent('Upload 40%')
    expect(row).toHaveTextContent('2 KB/s')
    expect(screen.queryByText(/100%/u)).toBeNull()
  })
})

describe('a running download', () => {
  it('shows its download’s share, speed and time left, and once downloaded those of its upload over it [spec: downloads/tasks/progress/both-transfers-shown]', async () => {
    const MB = 1024 ** 2
    const progress = { totalBytes: 1200 * MB, connections: null, seeders: null }
    server.use(
      http.get('/api/downloads', () =>
        HttpResponse.json({
          items: [
            download('Sintel', {
              progress: {
                ...progress,
                downloadedBytes: 600 * MB,
                storageUploadedBytes: 0,
                downloadBps: 2 * MB,
                storageUploadBps: 0,
              },
            }),
            download('Sermon', {
              stage: 'uploading',
              progress: {
                ...progress,
                downloadedBytes: 1200 * MB,
                storageUploadedBytes: 300 * MB,
                downloadBps: 0,
                storageUploadBps: 5 * MB,
              },
            }),
          ],
          pagination: { page: 1, pageSize: 20, totalItems: 2, totalPages: 1 },
        }),
      ),
    )
    renderApp('/downloads')

    expect(await screen.findByRole('progressbar', { name: 'Sintel · Download' })).toHaveAttribute('aria-valuenow', '50')
    expect(screen.getByRole('progressbar', { name: 'Sintel · Upload' })).toHaveAttribute('aria-valuenow', '0')
    const downloading = screen.getByRole('listitem', { name: 'Sintel' })
    expect(downloading).toHaveTextContent('Download 50% · 0.59 / 1.2 GB')
    expect(downloading).toHaveTextContent('2 MB/s')
    expect(downloading).toHaveTextContent('5 min left')

    expect(screen.getByRole('progressbar', { name: 'Sermon · Upload' })).toHaveAttribute('aria-valuenow', '25')
    expect(screen.getByRole('progressbar', { name: 'Sermon · Download' })).toHaveAttribute('aria-valuenow', '100')
    const uploading = screen.getByRole('listitem', { name: 'Sermon' })
    expect(uploading).toHaveTextContent('Upload 25% · 0.29 / 1.2 GB')
    expect(uploading).toHaveTextContent('5 MB/s')
    expect(uploading).toHaveTextContent('3 min left')
  })
})

describe('a download checked before its upload', () => {
  it('shows how much of it is checked, not a finished download standing still [spec: downloads/tasks/progress/check-shown]', async () => {
    const MB = 1024 ** 2
    const checking = download('Sintel', {
      progress: {
        downloadedBytes: 1200 * MB,
        storageUploadedBytes: 0,
        checkedBytes: 300 * MB,
        totalBytes: 1200 * MB,
        downloadBps: 0,
        storageUploadBps: 0,
        connections: 2,
        seeders: 0,
      },
    })
    server.use(
      http.get('/api/downloads', () =>
        HttpResponse.json({ items: [checking], pagination: { page: 1, pageSize: 20, totalItems: 1, totalPages: 1 } }),
      ),
    )
    renderApp('/downloads')

    const row = await screen.findByRole('listitem', { name: 'Sintel' })
    expect(row).toHaveTextContent('Check before upload 25% · 0.29 / 1.2 GB')
    expect(row).toHaveTextContent('Checking')
    expect(row).not.toHaveTextContent('100%')
    expect(row).not.toHaveTextContent('B/s')
    expect(within(row).getByRole('progressbar', { name: 'Sintel · Check before upload' })).toHaveAttribute(
      'aria-valuenow',
      '25',
    )
  })
})

describe('a download that failed', () => {
  it('shows why it failed and runs it again or removes it [spec: downloads/tasks/retry/retry-failed]', async () => {
    let retried: string | null = null
    let removed: string | null = null
    server.use(
      http.get('/api/downloads', () =>
        HttpResponse.json({
          items: [
            download('Lost', {
              status: 'failed',
              stage: null,
              error: 'upload: storage returned HTTP 503 for part 3',
            }),
          ],
          pagination: { page: 1, pageSize: 20, totalItems: 1, totalPages: 1 },
        }),
      ),
      http.post('/api/downloads/:id/retries', ({ params }) => {
        retried = String(params.id)
        return HttpResponse.json(download('Lost-retry', {}), { status: 201 })
      }),
      http.delete('/api/downloads/:id', ({ params }) => {
        removed = String(params.id)
        return new HttpResponse(null, { status: 204 })
      }),
    )
    renderApp('/downloads')

    expect(await screen.findByText('upload: storage returned HTTP 503 for part 3')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Retry downloading Lost' }))
    await waitFor(() => expect(retried).toBe('Lost'))
    fireEvent.click(screen.getByRole('button', { name: 'Remove the download of Lost' }))
    await waitFor(() => expect(removed).toBe('Lost'))
  })
})

describe('a film refused as a probable fake', () => {
  const serveFake = () => {
    const retries: unknown[] = []
    server.use(
      http.get('/api/downloads', () =>
        HttpResponse.json({
          items: [
            download('Dune', {
              status: 'failed',
              stage: null,
              error: 'The video runs 24 minutes (/problems/no-matching-files).',
              leftOutFiles: [{ path: 'Dune.mkv', reason: 'far-shorter-than-film', fileMinutes: 24, filmMinutes: 151 }],
            }),
          ],
          pagination: { page: 1, pageSize: 20, totalItems: 1, totalPages: 1 },
        }),
      ),
      http.post('/api/downloads/Dune/retries', async ({ request }) => {
        retries.push(await request.json())
        return HttpResponse.json(download('Dune-again', {}), { status: 201 })
      }),
    )
    return retries
  }

  it('says how long the file and the film run, and lets an administrator store it anyway [spec: downloads/tasks/archive/fake-film-stored-anyway]', async () => {
    const retries = serveFake()
    renderApp('/downloads', { role: 'admin' })
    expect(await screen.findByText('Probably a fake: the file runs 24 min, the film 151 min')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Store anyway' }))
    await waitFor(() => expect(retries).toEqual([{ acceptsShortFilm: true }]))
  })

  it('shows other members the reason without that choice [spec: downloads/tasks/archive/fake-film-stored-anyway]', async () => {
    serveFake()
    renderApp('/downloads', { role: 'user' })
    expect(await screen.findByText(/Probably a fake/)).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Store anyway' })).not.toBeInTheDocument()
  })
})

describe('a download’s peers', () => {
  it('shows a running torrent’s connections and seeders, and a web download’s connections alone [spec: downloads/tasks/progress/connections-and-seeders-shown]', async () => {
    const progress = {
      downloadedBytes: 10,
      storageUploadedBytes: 0,
      totalBytes: 100,
      downloadBps: 1,
      storageUploadBps: 0,
    }
    server.use(
      http.get('/api/downloads', () =>
        HttpResponse.json({
          items: [
            download('Sintel', { progress: { ...progress, connections: 7, seeders: 1 } }),
            download('Sermon', { sourceType: 'http', progress: { ...progress, connections: 2, seeders: null } }),
            download('Lost', { status: 'failed', stage: null, progress: { ...progress, connections: 4, seeders: 3 } }),
          ],
          pagination: { page: 1, pageSize: 20, totalItems: 3, totalPages: 1 },
        }),
      ),
    )
    renderApp('/downloads')

    expect(await screen.findByText('Agent · 7 connections · 1 seeder')).toBeInTheDocument()
    expect(screen.getByText('Agent · 2 connections')).toBeInTheDocument()
    expect(screen.queryByText(/4 connections/u)).toBeNull()
  })
})

describe('a download whose node named why it failed', () => {
  it('says why in the reader’s language and keeps the node’s message for a closer look [spec: downloads/tasks/progress/failure-reason-shown]', async () => {
    server.use(
      http.get('/api/downloads', () =>
        HttpResponse.json({
          items: [
            download('Lost', {
              status: 'failed',
              stage: null,
              error: 'download: torrent stalled: no new bytes for 6h0m0s',
              failureCode: 'stalled',
            }),
          ],
          pagination: { page: 1, pageSize: 20, totalItems: 1, totalPages: 1 },
        }),
      ),
    )
    renderApp('/downloads')

    const reason = await screen.findByText('The download stalled: no new data arrived for a long time.')
    const message = screen.getByText('download: torrent stalled: no new bytes for 6h0m0s')
    expect(message).not.toBeVisible()
    fireEvent.click(reason)
    expect(message).toBeVisible()

    await i18n.changeLanguage('zh-CN')
    expect(await screen.findByText('下载停滞：很长时间没有收到任何新数据。')).toBeInTheDocument()
    await i18n.changeLanguage('en-US')
  })
})

describe('a download’s status and the reason for it', () => {
  it('shows every ended or waiting download’s status in one place and its reason beside it [spec: downloads/tasks/showing/status-apart-from-reason]', async () => {
    const taken =
      'upload: submit manifest failed with HTTP 502: {"type":"<url> upstream service is unavailable","status":502,"detail":"There is already a different file at this location."}'
    server.use(
      http.get('/api/downloads', () =>
        HttpResponse.json({
          items: [
            download('Taken', { status: 'failed', stage: null, error: taken, failureCode: 'storage-rejected' }),
            download('Dropped', { status: 'canceled', stage: null, error: 'Canceled by user.' }),
            download('Waiting', { status: 'queued', stage: null, queueReason: 'pending' }),
            download('Done', { status: 'completed', stage: null, completedAt: new Date().toISOString() }),
          ],
          pagination: { page: 1, pageSize: 20, totalItems: 4, totalPages: 1 },
        }),
      ),
    )
    renderApp('/downloads')

    const taking = await screen.findByRole('listitem', { name: 'Taken' })
    expect(within(taking).getByText('Failed')).toBeInTheDocument()
    expect(
      within(taking).getByText('The storage already has a different file in that place, which was kept.'),
    ).toBeInTheDocument()
    expect(within(taking).getByText(taken)).not.toBeVisible()
    const dropped = screen.getByRole('listitem', { name: 'Dropped' })
    expect(within(dropped).getByText('Canceled')).toBeInTheDocument()
    expect(within(dropped).queryByText('Canceled by user.')).toBeNull()
    const waiting = screen.getByRole('listitem', { name: 'Waiting' })
    expect(within(waiting).getByText('Queued')).toBeInTheDocument()
    const done = screen.getByRole('listitem', { name: 'Done' })
    expect(within(done).getByText('Completed')).toBeInTheDocument()
    expect(within(done).getByText('today')).toBeInTheDocument()
  })
})

describe('a hosted download waiting in the cloud queue', () => {
  it('says it is queued and why, in the reader’s language', async () => {
    server.use(
      http.get('/api/downloads', () =>
        HttpResponse.json({
          items: [
            download('Waiting', {
              downloaderKind: 'hosted',
              downloaderName: 'Hosted download',
              status: 'queued',
              queueReason: 'account-limit',
              stage: null,
              progress: {
                downloadedBytes: 0,
                storageUploadedBytes: 0,
                totalBytes: null,
                downloadBps: 0,
                storageUploadBps: 0,
              },
            }),
          ],
          pagination: { page: 1, pageSize: 20, totalItems: 1, totalPages: 1 },
        }),
      ),
    )
    renderApp('/downloads')
    expect(
      await screen.findByText(/Waiting in the hosted download queue: your account already runs as many tasks/u),
    ).toBeTruthy()
    expect(screen.queryByRole('progressbar')).toBeNull()
  })
})

describe('pausing a download', () => {
  it('can cancel a download paused while its node is away [spec: downloads/tasks/pause/cancel-paused]', async () => {
    let item = download('Sintel', { status: 'paused', managementSupported: true })
    server.use(
      http.get('/api/downloads', () =>
        HttpResponse.json({ items: [item], pagination: { page: 1, pageSize: 20, totalItems: 1, totalPages: 1 } }),
      ),
      http.put('/api/downloads/Sintel/cancellation', () => {
        item = download('Sintel', { status: 'canceled', stage: null })
        return HttpResponse.json({ downloadId: 'Sintel' }, { status: 201 })
      }),
    )
    renderApp('/downloads')

    fireEvent.click(await screen.findByRole('button', { name: /^Cancel$/u }))
    expect(await screen.findByRole('button', { name: 'Retry downloading Sintel' })).toBeInTheDocument()
  })

  it('pauses a running download and resumes a paused one', async () => {
    let item = download('Sintel', { managementSupported: true })
    const calls: string[] = []
    server.use(
      http.get('/api/downloads', () =>
        HttpResponse.json({ items: [item], pagination: { page: 1, pageSize: 20, totalItems: 1, totalPages: 1 } }),
      ),
      http.put('/api/downloads/:id/suspension', ({ params }) => {
        calls.push(`pause ${params.id}`)
        item = download('Sintel', {
          managementSupported: true,
          status: 'paused',
          progress: { ...item.progress, downloadBps: 0 },
        })
        return HttpResponse.json(
          { downloadId: params.id, createdAt: '2026-12-03T00:00:00.000Z', links: {} },
          { status: 201 },
        )
      }),
      http.delete('/api/downloads/:id/suspension', ({ params }) => {
        calls.push(`resume ${params.id}`)
        item = download('Sintel', { managementSupported: true, status: 'resuming' })
        return new HttpResponse(null, { status: 204 })
      }),
    )
    renderApp('/downloads')

    fireEvent.click(await screen.findByRole('button', { name: 'Pause downloading Sintel' }))
    await waitFor(() => expect(calls).toEqual(['pause Sintel']))
    fireEvent.click(await screen.findByRole('button', { name: 'Resume downloading Sintel' }))
    await waitFor(() => expect(calls).toEqual(['pause Sintel', 'resume Sintel']))
    expect(await screen.findByRole('button', { name: 'Pause downloading Sintel' })).toBeInTheDocument()
  })
})

describe('the download list', () => {
  it('shows a song’s download as the song, with its artists and album cover, reading nothing per download [spec: downloads/list/song-shown]', async () => {
    const reads: string[] = []
    const song = {
      kind: 'song',
      mediaKey: 'airmeta:song:01JSONG0000000000000000000',
      title: 'Lucky Day',
      creators: ['Utada Hikaru', 'Shiina Ringo'],
      year: null,
      imageUrl: 'https://images.example/album-cover.jpg',
      backdropUrl: null,
      overview: null,
      seasonNumber: null,
      episodeNumber: null,
    }
    const film = {
      ...song,
      kind: 'film',
      mediaKey: 'tmdb:movie:741001',
      title: 'List Film',
      creators: [],
      year: '2026',
      imageUrl: null,
    }
    server.use(
      http.get('/api/downloads', ({ request }) => {
        const query = new URL(request.url).searchParams
        if (query.get('include') === 'work') reads.push('downloads with their works')
        const items = [
          download('Utada.Hikaru-Lucky.Day.2026.FLAC-GRP', {
            status: 'completed',
            work: song,
            resourceKey: song.mediaKey,
            category: 'media:music',
          }),
          download('List.Film.2026.1080p', { status: 'completed', work: film, resourceKey: film.mediaKey }),
        ]
        return HttpResponse.json({
          items,
          pagination: { page: 1, pageSize: 20, totalItems: items.length, totalPages: 1 },
        })
      }),
      ...['/api/catalog/*', '/api/music/*', '/api/books/*', '/api/media/*', '/api/tv/*', '/api/movies/*'].map((path) =>
        http.get(path, ({ request }) => {
          reads.push(new URL(request.url).pathname)
          return HttpResponse.json(null, { status: 500 })
        }),
      ),
    )
    renderApp('/downloads')

    expect(await screen.findByText('Lucky Day')).toBeInTheDocument()
    expect(screen.getByText('Utada Hikaru, Shiina Ringo · Agent', { exact: false })).toBeInTheDocument()
    expect(screen.getByRole('listitem', { name: 'Lucky Day' }).querySelector('img')).toHaveAttribute(
      'src',
      'https://images.example/album-cover.jpg',
    )
    expect(screen.queryByText(/Utada\.Hikaru-Lucky/)).not.toBeInTheDocument()
    expect(screen.getByText('List Film')).toBeInTheDocument()
    expect(reads).toEqual(['downloads with their works'])
  })
})

it('has a label for each download status in both languages [spec: downloads/tasks/showing/status-language]', () => {
  for (const { value: lng } of supportedLanguages) {
    const keys = DOWNLOAD_STATUSES.map((status) =>
      status === 'completed' ? 'downloadStatusCompleted' : `downloadStatus_${status}`,
    )
    expect(keys.filter((key) => !i18n.getResource(lng, 'translation', key))).toEqual([])
  }
})

describe('a retry refused because the storage is full', () => {
  const GB = 1024 ** 3
  const alreadyFull = {
    type: 'https://app.test/problems/storage-full',
    title: 'Storage is full',
    status: 409,
    detail: 'Storage "Quark" is full.',
    storageName: 'Quark',
    usedBytes: 21_120_799_807,
    totalBytes: 10_737_418_240,
    releaseBytes: 3_573_558_811,
  }
  const noRoom = {
    type: 'https://app.test/problems/storage-full',
    title: 'Storage is full',
    status: 409,
    detail: 'Storage "Quark" does not have enough free space for this download.',
    storageName: 'Quark',
    usedBytes: 8 * GB,
    totalBytes: 10 * GB,
    releaseBytes: 3_573_558_811,
  }

  it.each([
    {
      language: 'en-US',
      case: 'already full',
      problem: alreadyFull,
      expected: 'Storage "Quark" is full and cannot take this download.',
    },
    {
      language: 'en-US',
      case: 'insufficient space',
      problem: noRoom,
      expected: 'Storage "Quark" does not have enough free space for this download.',
    },
    { language: 'zh-CN', case: 'already full', problem: alreadyFull, expected: '存储「Quark」已满，无法开始下载。' },
    {
      language: 'zh-CN',
      case: 'insufficient space',
      problem: noRoom,
      expected: '存储「Quark」剩余空间不足，无法开始下载。',
    },
  ])('[spec: downloads/tasks/routing/storage-full-message] shows why in $language when $case and keeps the failed download', async ({
    language,
    problem,
    expected,
  }) => {
    const previous = window.localStorage.getItem('language')
    window.localStorage.setItem('language', language)
    await i18n.changeLanguage(language)
    try {
      server.use(
        http.put('/api/account/interface-language', () => new HttpResponse(null, { status: 204 })),
        http.get('/api/downloads', () =>
          HttpResponse.json({
            items: [
              download('Lost', {
                status: 'failed',
                stage: null,
                error: 'upload: storage returned HTTP 503 for part 3',
              }),
            ],
            pagination: { page: 1, pageSize: 20, totalItems: 1, totalPages: 1 },
          }),
        ),
        http.post('/api/downloads/:id/retries', () =>
          HttpResponse.json(problem, { status: 409, headers: { 'content-type': 'application/problem+json' } }),
        ),
      )
      renderApp('/downloads')

      expect(await screen.findByText('upload: storage returned HTTP 503 for part 3')).toBeInTheDocument()
      const retryName = language === 'zh-CN' ? '重试下载 Lost' : 'Retry downloading Lost'
      fireEvent.click(screen.getByRole('button', { name: retryName }))
      expect(await screen.findByText(expected)).toBeInTheDocument()
      expect(screen.getByText('upload: storage returned HTTP 503 for part 3')).toBeInTheDocument()
      expect(screen.getByRole('button', { name: retryName })).toBeInTheDocument()
    } finally {
      if (previous === null) window.localStorage.removeItem('language')
      else window.localStorage.setItem('language', previous)
      await i18n.changeLanguage('en-US')
    }
  })
})
