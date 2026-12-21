import type { IngestAttempt } from '@shared/types/acquisition'
import type { RequestSummary } from '@shared/types/requests'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { render, screen } from '@testing-library/react'
import { HttpResponse, http } from 'msw'
import { describe, expect, it } from 'vitest'
import { RequestAttemptsDialog } from '@/components/requests/request-attempts-dialog'
import '@/i18n'
import { server } from '@/test/msw'

const request: RequestSummary = {
  id: 'request-x',
  mediaKey: 'tmdb:movie:1',
  kind: 'movie',
  seasonNumber: null,
  bookFormat: null,
  subscriptionId: null,
  title: 'A film',
  year: '2026',
  imageUrl: null,
  status: 'approved',
  stage: 'failed',
  rejectionReason: null,
  requester: { id: 'user-1', name: 'Test User' },
  download: null,
  fulfilmentMessage: null,
  fulfilmentDetail: null,
  nextSearchAt: null,
  nextAirDate: null,
  createdAt: '2026-12-01T00:00:00.000Z',
  updatedAt: '2026-12-01T00:01:00.000Z',
}

function attempt(detail: string | null): IngestAttempt {
  return {
    id: 'attempt-1',
    kind: 'transfer',
    releaseTitle: 'Film 2026',
    storageName: '123 Pan',
    status: 'failed',
    reason: 'transfer-failed',
    detail,
    createdAt: '2026-12-01T00:00:00.000Z',
    updatedAt: '2026-12-01T00:01:00.000Z',
  }
}

function serveAttempts(detail: string | null) {
  server.use(http.get('/api/requests/:id/attempts', () => HttpResponse.json({ items: [attempt(detail)] })))
}

function renderDialog() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  return render(
    <QueryClientProvider client={client}>
      <RequestAttemptsDialog request={request} onClose={() => {}} />
    </QueryClientProvider>,
  )
}

describe('an attempt row [spec: requests/transfer-failure-named]', () => {
  it('shows the failure’s reason with the drive’s own answer', async () => {
    serveAttempts('123pan answered code 5999: X')
    renderDialog()
    expect(await screen.findByText('the drive transfer failed: 123pan answered code 5999: X')).toBeInTheDocument()
  })

  it('shows only the reason when the drive gave no answer', async () => {
    serveAttempts(null)
    renderDialog()
    expect(await screen.findByText('the drive transfer failed')).toBeInTheDocument()
  })
})
