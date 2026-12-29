import type { AppRuntimeConfig } from '@shared/types/metadata'
import { act, screen, waitFor, within } from '@testing-library/react'
import { HttpResponse, http } from 'msw'
import { describe, expect, it } from 'vitest'
import { createLiveEventHandler } from '@/shared/lib/live'
import { server } from '@/test/msw'
import { renderApp } from '@/test/render-app'

const now = Date.now()
const iso = (ago = 0) => new Date(now - ago).toISOString()

const runtime = (configured: boolean): AppRuntimeConfig => ({
  tmdb: { connection: 'proxy', proxyAvailable: configured, configured, language: 'en-US' },
})

function serveOverview({ configured = true, active = false } = {}) {
  const items = (values: unknown[]) => HttpResponse.json({ items: configured ? values : [] })
  server.use(
    http.get('/api/config', () => HttpResponse.json(runtime(configured))),
    http.get('/api/media-sources', () => items([])),
    http.get('/api/indexers', () =>
      items([
        { id: 'knaben', enabled: true, kind: 'knaben', healthStatus: 'online', healthCheckedAt: iso(90_000_000) },
        { id: 'torznab', enabled: true, kind: 'torznab', healthStatus: 'offline', healthCheckedAt: iso(90_000_000) },
      ]),
    ),
    http.get('/api/downloaders', () =>
      items([
        {
          id: 'node',
          enabled: true,
          kind: 'agent',
          node: { nodeName: 'Home NAS' },
          healthStatus: 'online',
          activity: { downloadBps: 18_400_000 },
        },
      ]),
    ),
    http.get('/api/storages', () =>
      items([{ id: 'drive', name: 'OneDrive', isEnabled: true, healthStatus: 'online' }]),
    ),
    http.get('/api/storage-usage', () =>
      HttpResponse.json({
        storages: [
          { storageId: 'drive', totalBytes: 1000, usedBytes: 990, byKind: { movie: 990, series: 0, unidentified: 0 } },
        ],
        library: { movies: 1, series: 0, episodes: 0 },
      }),
    ),
    http.get('/api/members', () =>
      items([{ id: 'lin', name: 'Lin', lastActiveAt: iso(3_600_000), watching: { title: 'A paused title' } }]),
    ),
    http.get('/api/storage-scans', () =>
      items(active ? [{ id: 'scan', storageId: 'drive', status: 'completed', finishedAt: iso(5000) }] : []),
    ),
    http.get('/api/node-tasks', ({ request }) => {
      const group = new URL(request.url).searchParams.get('group')
      const running = {
        id: 'upload',
        downloaderId: 'node',
        status: 'running',
        stage: 'uploading',
        downloadBps: 0,
        downloadedBytes: 100,
        storageUploadBps: 1_200_000,
      }
      return items(active && group === 'active' ? [running] : [])
    }),
  )
}

describe('AdminOverviewPage', () => {
  it('shows known service and member states with their management links [spec: instance/overview-marks-missing-setup]', async () => {
    serveOverview()
    renderApp('/admin')
    const graph = within(await screen.findByRole('figure', { name: 'System architecture' }))
    expect(await graph.findByRole('link', { name: /Airtrove.*Running/ })).toHaveAttribute('href', '/admin/site')
    expect(await graph.findByRole('link', { name: /Lin.*Last active/ })).toHaveAttribute(
      'href',
      '/admin/users?member=lin',
    )
    expect(await graph.findByRole('link', { name: /Metadata.*Status unknown/ })).toHaveAttribute(
      'href',
      '/admin/media-sources',
    )
    expect(await graph.findByRole('link', { name: /Indexers.*1 unreachable/ })).toHaveAttribute(
      'href',
      '/admin/indexers',
    )
    expect(await graph.findByRole('link', { name: /Download node.*MB\/s/ })).toHaveAttribute(
      'href',
      '/admin/downloaders',
    )
    expect(await graph.findByRole('link', { name: /Storages.*full/i })).toHaveAttribute('href', '/admin/storages')
    expect(graph.queryByText('A paused title')).not.toBeInTheDocument()
    expect(graph.queryByRole('button')).not.toBeInTheDocument()
    expect(graph.getByText('No recent activity')).toBeVisible()
  })

  it('keeps setup links in the four missing nodes [spec: instance/overview-marks-missing-setup]', async () => {
    serveOverview({ configured: false })
    renderApp('/admin')
    const graph = within(await screen.findByRole('figure'))
    for (const [label, path] of [
      ['Metadata', 'media-sources'],
      ['Indexers', 'indexers'],
      ['Download node', 'downloaders'],
      ['Storages', 'storages'],
    ]) {
      expect(await graph.findByRole('link', { name: new RegExp(`${label}.*Set up`) })).toHaveAttribute(
        'href',
        `/admin/${path}`,
      )
    }
  })

  it('lights the line backed by activity and updates a real upload from the live cache [spec: instance/overview-shows-activity]', async () => {
    serveOverview({ active: true })
    const { queryClient } = renderApp('/admin')
    const graph = await screen.findByRole('figure')
    expect(await within(graph).findByText('OneDrive finished scanning')).toBeVisible()
    const edge = (name: string) => graph.querySelector(`.overview-wires--wide [data-edge="${name}"]`)
    expect(edge('storage')?.querySelector('circle')).toBeInTheDocument()
    expect(edge('members')?.querySelector('circle')).toBeNull()
    expect(edge('indexers')?.querySelector('circle')).toBeNull()

    expect(await within(graph).findByText(/Uploading .*MB\/s/)).toBeVisible()
    expect(edge('upload')).toHaveAttribute('data-uploading', 'true')
    const handle = createLiveEventHandler(queryClient)
    act(() => {
      handle.handle({
        type: 'download.progress',
        id: 'upload',
        stage: 'uploading',
        downloadBps: 0,
        storageUploadBps: 0,
        connections: null,
        seeders: null,
        downloadedBytes: 100,
        storageUploadedBytes: 100,
        checkedBytes: null,
        totalBytes: 100,
      })
    })
    await waitFor(() => expect(edge('upload')?.querySelector('circle')).toBeNull())
    handle.dispose()
  })
})
