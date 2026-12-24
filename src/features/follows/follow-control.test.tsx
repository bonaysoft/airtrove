import type { Subscription, SubscriptionMode, SubscriptionSubject } from '@shared/types/subscriptions'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { fireEvent, render, screen } from '@testing-library/react'
import { describe, expect, it } from 'vitest'
import { FollowControl } from './follow-control'

const NOTE =
  'Withdraws the requests it made that have not started downloading, unless another follow or list of yours also asks for them.'

function follow(subject: SubscriptionSubject, mode: SubscriptionMode): Subscription {
  return {
    id: `s-${subject}-${mode}`,
    subject,
    subjectKey: `${subject}:1`,
    mode,
    scope: subject === 'series' ? null : 'new',
    bookFormats: null,
    title: 'Subject',
    subtitle: null,
    imageUrl: null,
    newCount: 0,
    createdAt: '2026-12-04T00:00:00Z',
  }
}

describe('stopping a follow', () => {
  it.each([
    ['artist', 'auto'],
    ['artist', 'notify'],
    ['author', 'auto'],
    ['author', 'notify'],
    ['series', 'auto'],
    ['series', 'notify'],
  ] as const)('says what happens to the requests of a %s follow in %s mode [spec: follows/stop-says-requests]', async (subject, mode) => {
    const client = new QueryClient({ defaultOptions: { mutations: { retry: false } } })
    render(
      <QueryClientProvider client={client}>
        <FollowControl
          subject={subject}
          subjectKey={`${subject}:1`}
          name="Subject"
          follow={follow(subject, mode)}
          look="chip"
        />
      </QueryClientProvider>,
    )

    fireEvent.click(screen.getByRole('button', { name: 'Following' }))
    const stop = await screen.findByRole('menuitem', { name: 'Stop following' })
    expect(stop).toHaveAccessibleDescription(NOTE)
  })
})
