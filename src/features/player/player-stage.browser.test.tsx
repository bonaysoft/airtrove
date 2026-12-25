import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { fireEvent, render, screen } from '@testing-library/react'
import { MemoryRouter } from 'react-router'
import { afterEach, expect, test, vi } from 'vitest'
import { page } from 'vitest/browser'
import { WebPlayer } from './web-player'

afterEach(async () => {
  vi.restoreAllMocks()
  document.documentElement.style.removeProperty('--safe-top')
  await page.viewport(1280, 720)
})

test('a phone held upright gets the player sideways, and can turn it upright [spec: playback/phone-sideways]', async () => {
  await page.viewport(390, 844)
  document.documentElement.style.setProperty('--safe-top', '47px')
  const matchMedia = window.matchMedia.bind(window)
  vi.spyOn(window, 'matchMedia').mockImplementation((query) =>
    matchMedia(query.replace('(pointer: coarse)', '(width > 0px)')),
  )
  vi.spyOn(window.screen.orientation as ScreenOrientation & { lock: () => Promise<void> }, 'lock').mockRejectedValue(
    new DOMException('No lock', 'NotSupportedError'),
  )
  render(
    <QueryClientProvider client={new QueryClient()}>
      <MemoryRouter>
        <WebPlayer
          src="data:video/mp4;base64,"
          title="Dune"
          playbackTitle={null}
          playback={{ positionSeconds: 0, durationSeconds: 6000 } as never}
          subtitles={[]}
          backHref="/"
        />
      </MemoryRouter>
    </QueryClientProvider>,
  )

  const player = screen.getByRole('group', { name: /player/i })
  const rect = (element: Element) => element.getBoundingClientRect()
  const filled = () => [rect(player).left, rect(player).top, rect(player).width, rect(player).height].map(Math.round)
  expect([player.clientWidth, player.clientHeight]).toEqual([844, 390])
  expect(filled()).toEqual([0, 0, 390, 844])
  const back = rect(screen.getByRole('link', { name: 'Back' }))
  expect(back.top).toBeGreaterThanOrEqual(47)
  expect(back.left).toBeGreaterThan(195)

  const scrub = screen.getByRole('slider', { name: 'Playback position' })
  const bar = rect(scrub)
  expect(bar.height).toBeGreaterThan(700)
  fireEvent.pointerMove(scrub, { clientX: bar.left + 5, clientY: bar.top + bar.height / 4 })
  expect(scrub).toHaveTextContent('25:00')

  await page.getByRole('button', { name: 'Watch upright' }).click()
  expect([player.clientWidth, player.clientHeight]).toEqual([390, 844])
  for (const button of player.querySelectorAll('[data-interactive] button')) {
    expect(rect(button).right).toBeLessThanOrEqual(390)
  }
  await page.getByRole('button', { name: 'Watch sideways' }).click()
  expect([player.clientWidth, player.clientHeight]).toEqual([844, 390])
})
