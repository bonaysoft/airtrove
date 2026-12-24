import { QueryClient, QueryClientProvider, useQuery } from '@tanstack/react-query'
import { act, renderHook, waitFor } from '@testing-library/react'
import type { ReactNode } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createRequest } from '@/shared/api'
import { queryKeys } from '@/shared/lib/query-keys'
import { useCreateRequest } from './use-request-queries'

vi.mock('@/shared/api', async (original) => ({
  ...(await original<typeof import('@/shared/api')>()),
  createRequest: vi.fn(),
}))

let client: QueryClient

beforeEach(() => {
  vi.clearAllMocks()
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
})

afterEach(() => client.clear())

function wrapper({ children }: { children: ReactNode }) {
  return <QueryClientProvider client={client}>{children}</QueryClientProvider>
}

describe('requesting a work [spec: requests/create]', () => {
  it('settles once the work shows as requested, without waiting for the lists to reload', async () => {
    vi.mocked(createRequest).mockResolvedValue({ id: 'request-1' } as Awaited<ReturnType<typeof createRequest>>)
    let availability = 'Request'
    const never = new Promise<string>(() => undefined)
    const { result } = renderHook(
      () => ({
        create: useCreateRequest(),
        state: useQuery({ queryKey: queryKeys.availability.title('tmdb:movie:1'), queryFn: async () => availability }),
        list: useQuery({ queryKey: queryKeys.requests.root, queryFn: () => never, enabled: true }),
      }),
      { wrapper },
    )
    await waitFor(() => expect(result.current.state.data).toBe('Request'))
    availability = 'Requested'

    await act(async () => {
      await result.current.create.mutateAsync({ mediaKey: 'tmdb:movie:1' })
    })

    expect(client.getQueryData(queryKeys.availability.title('tmdb:movie:1'))).toBe('Requested')
    expect(client.getQueryState(queryKeys.requests.root)?.fetchStatus).toBe('fetching')
    await waitFor(() => expect(result.current.create.isSuccess).toBe(true))
  })
})
