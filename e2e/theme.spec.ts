import type { Page } from '@playwright/test'
import { expect, test } from './support/test'

const LIGHT_GROUND = 'rgb(255, 255, 255)'
const DARK_GROUND = 'rgb(12, 11, 10)'
const DARK_INK = 'rgb(243, 239, 233)'
const TITLE_ID = 693134

const background = (page: Page) => page.evaluate(() => getComputedStyle(document.documentElement).backgroundColor)

test('the chosen appearance is applied before the app runs, and follows the device by default [spec: appearance/first-paint]', async ({
  page,
}) => {
  await page.goto('/')

  await page.emulateMedia({ colorScheme: 'light' })
  await page.goto('/settings')
  await expect(page.getByRole('radio', { name: 'System' })).toBeChecked()
  await expect.poll(() => background(page)).toBe(LIGHT_GROUND)
  await page.emulateMedia({ colorScheme: 'dark' })
  await expect.poll(() => background(page)).toBe(DARK_GROUND)

  await page.getByText('Light', { exact: true }).click()
  await expect.poll(() => background(page)).toBe(LIGHT_GROUND)
  await page.route('**/src/app/main.tsx', (route) => route.abort())
  await page.reload()
  expect(await page.evaluate(() => document.documentElement.dataset.theme)).toBe('light')
  await page.unroute('**/src/app/main.tsx')

  await page.addInitScript(() => {
    const observer = new MutationObserver(() => {
      if (!document.body) return
      ;(window as unknown as { themeAtBody?: string }).themeAtBody = document.documentElement.dataset.theme
      observer.disconnect()
    })
    observer.observe(document, { childList: true, subtree: true })
  })
  await page.reload()
  expect(await page.evaluate(() => (window as unknown as { themeAtBody?: string }).themeAtBody)).toBe('light')
  await expect.poll(() => background(page)).toBe(LIGHT_GROUND)

  await page.getByText('System', { exact: true }).click()
  await expect.poll(() => background(page)).toBe(DARK_GROUND)
})

test('the status bar of an installed app opens in the colour of the page [spec: phone/status-bar-follows-page]', async ({
  page,
}) => {
  const statusBar = () =>
    page.evaluate(() => {
      const shown = [...document.querySelectorAll<HTMLMetaElement>('meta[name="theme-color"]')].find(
        (meta) => matchMedia(meta.media).matches,
      )
      const probe = document.createElement('i')
      probe.style.color = shown?.content ?? ''
      return probe.style.color
    })
  await page.goto('/')
  await expect(page.locator('meta[name="apple-mobile-web-app-status-bar-style"]')).toHaveAttribute('content', 'default')
  for (const chosen of [null, 'light', 'dark']) {
    await page.evaluate(
      (theme) => (theme ? localStorage.setItem('theme', theme) : localStorage.removeItem('theme')),
      chosen,
    )
    for (const colorScheme of ['light', 'dark'] as const) {
      await page.emulateMedia({ colorScheme })
      await page.reload()
      const expected = (chosen ?? colorScheme) === 'light' ? LIGHT_GROUND : DARK_GROUND
      expect(await background(page), `${chosen} on a ${colorScheme} device`).toBe(expected)
      expect(await statusBar(), `${chosen} on a ${colorScheme} device`).toBe(expected)
    }
  }
})

test('artwork regions keep their dark scrim and light text in the light appearance [spec: appearance/artwork-stays-dark]', async ({
  page,
}) => {
  await page.emulateMedia({ colorScheme: 'light' })
  await page.goto('/')
  await stubTitle(page)

  await page.goto(`/movies/${TITLE_ID}`)
  await expect.poll(() => background(page)).toBe(LIGHT_GROUND)
  const stage = page.locator('section[data-theme="dark"]').first()
  await expect(stage.getByText('Dune: Part Two', { exact: true }).first()).toBeVisible()
  expect(await stage.evaluate((element) => getComputedStyle(element).backgroundColor)).toBe(DARK_GROUND)
  expect(
    await stage
      .getByText('Dune: Part Two', { exact: true })
      .first()
      .evaluate((element) => getComputedStyle(element).color),
  ).toBe(DARK_INK)

  await page.context().clearCookies()
  await page.goto('/login')
  const signInPage = page.locator('[data-theme="dark"]').filter({ has: page.getByRole('heading', { level: 1 }) })
  await expect(signInPage).toBeVisible()
  expect(await signInPage.evaluate((element) => getComputedStyle(element).color)).toBe(DARK_INK)
})

async function stubTitle(page: Page) {
  const title = {
    id: TITLE_ID,
    kind: 'movie',
    title: 'Dune: Part Two',
    originalTitle: 'Dune: Part Two',
    overview: 'Paul Atreides unites with the Fremen.',
    releaseYear: '2024',
    rating: 8.2,
    posterUrl: null,
    backdropUrl: null,
    genres: ['Science Fiction'],
    aliases: [],
    englishTitle: 'Dune: Part Two',
    tagline: null,
    status: null,
    homepage: null,
    runtime: '2h 46m',
    language: 'en',
    country: null,
    director: null,
    directorId: null,
    writers: [],
    cast: [],
    watch: null,
    videos: [],
    images: [],
    logoUrl: null,
    collection: null,
    directorFilms: [],
    recommendations: [],
    similar: [],
    seasons: [],
    releaseInfo: null,
    ids: { tmdb: String(TITLE_ID), imdb: null, tvdb: null },
  }
  await page.route(new RegExp(`/api/catalog/movies/${TITLE_ID}(?:\\?.*)?$`), (route) => route.fulfill({ json: title }))
  await page.route(new RegExp(`/api/catalog/movies/${TITLE_ID}/extras(?:\\?.*)?$`), (route) =>
    route.fulfill({ json: { collection: null, directorFilms: [], externalRatings: [] } }),
  )
}
