import type { Page } from '@playwright/test'
import { expect } from './support'

export async function playFilm(page: Page, tmdbId: number) {
  await page
    .context()
    .route(`**/api/movie-playback-states/${tmdbId}`, (route) =>
      route.request().method() === 'PUT' ? route.abort() : route.continue(),
    )
  await page.goto(`/watch/movie/${tmdbId}`)
  const video = page.locator('video')
  await expect(video).toBeAttached()
  const start = await video.evaluate((element: HTMLVideoElement) => {
    element.muted = true
    void element.play().catch(() => undefined)
    return element.currentTime
  })
  await expect
    .poll(() => video.evaluate((element: HTMLVideoElement) => element.currentTime), {
      message: 'The web player decodes and advances the film',
    })
    .toBeGreaterThan(start + 1)
  return video
}
