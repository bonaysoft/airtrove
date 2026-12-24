import { QueryClient } from '@tanstack/react-query'
import { describe, expect, it, vi } from 'vitest'
import { ApiError } from '@/shared/api/client'
import { shouldRetryQuery } from './query-client'

describe('automatic retries of reads', () => {
  it('never asks again when the server answered, and once when the server was not reached', () => {
    for (const status of [400, 403, 404, 429, 500, 502, 503]) {
      expect(shouldRetryQuery(0, new ApiError('failed', status))).toBe(false)
    }
    expect(shouldRetryQuery(0, new TypeError('Failed to fetch'))).toBe(true)
    expect(shouldRetryQuery(1, new TypeError('Failed to fetch'))).toBe(false)
  })

  it('shows a busy answer after a single request', async () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: shouldRetryQuery, retryDelay: 0 } } })
    const read = vi.fn(async () => {
      throw new ApiError('Metadata is busy right now; try again shortly.', 503)
    })
    await expect(client.fetchQuery({ queryKey: ['title'], queryFn: read })).rejects.toThrow('Metadata is busy')
    expect(read).toHaveBeenCalledOnce()
  })
})
