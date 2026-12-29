import type { DownloadPage, DownloadSummary } from '@shared/types/acquisition'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, renderHook, waitFor } from '@testing-library/react'
import type { ReactNode } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { listDownloadTasks } from '@/shared/api'
import { connectLive } from '@/shared/lib/live'
import { useDownloadTasks } from './use-download-task-queries'

vi.mock('@/shared/api', () => ({ listDownloadTasks: vi.fn() }))

let client: QueryClient

beforeEach(() => {
  vi.clearAllMocks()
  vi.useFakeTimers({ shouldAdvanceTime: true })
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
})

afterEach(() => {
  client.clear()
  vi.unstubAllGlobals()
  vi.useRealTimers()
  vi.restoreAllMocks()
})

describe('useDownloadTasks polling', () => {
  it('polls while a download is active and stops after it reaches a terminal state', async () => {
    vi.mocked(listDownloadTasks)
      .mockResolvedValueOnce(page([task('running')]))
      .mockResolvedValueOnce(page([task('completed')]))

    const { result } = renderHook(() => useDownloadTasks('all'), { wrapper })
    await waitFor(() => expect(result.current.data?.pages[0].items[0].status).toBe('running'))

    await act(async () => vi.advanceTimersByTimeAsync(5_000))
    await waitFor(() => expect(result.current.data?.pages[0].items[0].status).toBe('completed'))
    expect(listDownloadTasks).toHaveBeenCalledTimes(2)

    await act(async () => vi.advanceTimersByTimeAsync(10_000))
    expect(listDownloadTasks).toHaveBeenCalledTimes(2)
  })

  it('does not poll a terminal-only page', async () => {
    vi.mocked(listDownloadTasks).mockResolvedValue(page([task('failed')]))

    const { result } = renderHook(() => useDownloadTasks('all'), { wrapper })
    await waitFor(() => expect(result.current.data?.pages[0].items[0].status).toBe('failed'))
    await act(async () => vi.advanceTimersByTimeAsync(10_000))

    expect(listDownloadTasks).toHaveBeenCalledTimes(1)
  })
})

describe('useDownloadTasks with the live connection', () => {
  it('stops polling while the live connection is open and polls again while it is down [spec: downloads/tasks/progress/polls-while-live-down, downloads/tasks/progress/no-polling-while-live]', async () => {
    vi.mocked(listDownloadTasks).mockResolvedValue(page([task('running')]))
    const sockets = stubWebSocket()

    const { result } = renderHook(() => useDownloadTasks('all'), { wrapper })
    await waitFor(() => expect(result.current.data?.pages[0].items[0].status).toBe('running'))
    const disconnect = connectLive(client, 'ws://app.test/api/live')

    await act(async () => sockets[0].open())
    await waitFor(() => expect(listDownloadTasks).toHaveBeenCalledTimes(2))
    await act(async () => vi.advanceTimersByTimeAsync(20_000))
    expect(listDownloadTasks).toHaveBeenCalledTimes(2)

    await act(async () => sockets[0].drop())
    await waitFor(() => expect(listDownloadTasks).toHaveBeenCalledTimes(3))
    await act(async () => vi.advanceTimersByTimeAsync(5_000))
    await waitFor(() => expect(listDownloadTasks).toHaveBeenCalledTimes(4))

    await act(async () => vi.advanceTimersByTimeAsync(1_000))
    await act(async () => sockets[1].open())
    const afterReconnect = vi.mocked(listDownloadTasks).mock.calls.length
    await act(async () => vi.advanceTimersByTimeAsync(20_000))
    expect(vi.mocked(listDownloadTasks).mock.calls.length).toBeLessThanOrEqual(afterReconnect + 1)
    disconnect()
  })
})

function stubWebSocket() {
  const sockets: FakeSocket[] = []
  class FakeSocket extends EventTarget {
    static readonly OPEN = 1
    readyState = 0
    constructor(readonly url: string) {
      super()
      sockets.push(this)
    }
    send() {}
    close() {
      this.readyState = 3
    }
    open() {
      this.readyState = 1
      this.dispatchEvent(new Event('open'))
    }
    drop() {
      this.readyState = 3
      this.dispatchEvent(new Event('close'))
    }
  }
  vi.stubGlobal('WebSocket', FakeSocket)
  return sockets
}

function wrapper({ children }: { children: ReactNode }) {
  return <QueryClientProvider client={client}>{children}</QueryClientProvider>
}

function page(items: DownloadSummary[]): DownloadPage {
  return { items, total: items.length, page: 1, pageSize: 20 }
}

function task(status: DownloadSummary['status']): DownloadSummary {
  return {
    id: 'download-1',
    resourceKey: 'tmdb:movie:550',
    resourceKind: 'search_result',
    managementSupported: false,
    monitoringSupported: true,
    submissionRecoverySupported: true,
    pollingRequired: !['completed', 'failed', 'canceled'].includes(status),
    downloaderId: 'zpan-1',
    downloaderName: 'ZPan',
    downloaderKind: 'agent',
    sourceType: 'magnet',
    name: 'Example',
    targetFolder: '/media',
    category: 'media:movie',
    tags: [],
    status,
    downloadedBytes: 0,
    storageUploadedBytes: 0,
    checkedBytes: null,
    totalBytes: 100,
    downloadBps: 0,
    storageUploadBps: 0,
    connections: null,
    seeders: null,
    failureCode: null,
    errorMessage: null,
    updatedAt: '2026-12-01T00:00:00.000Z',
    completedAt: null,
    leftOutFiles: [],
  }
}
