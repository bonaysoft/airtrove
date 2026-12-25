import type { Page } from '@playwright/test'
import { devices } from '@playwright/test'
import { expect, test } from './support/test'

test.use({ ...devices['Pixel 7'] })

const SCREENS = [
  { name: 'portrait', width: 390, height: 844 },
  { name: 'landscape', width: 844, height: 390 },
]

/** [spec: phone/typing-does-not-zoom] */
function smallFields(page: Page) {
  return page.evaluate(() =>
    [...document.querySelectorAll<HTMLInputElement | HTMLTextAreaElement>('input, textarea')]
      .filter((element) => {
        const box = element.getBoundingClientRect()
        if (box.width === 0 || box.height === 0) return false
        const style = getComputedStyle(element)
        if (style.visibility === 'hidden' || style.display === 'none' || style.opacity === '0') return false
        if (element.closest('.sr-only') || element.classList.contains('sr-only')) return false
        return !['checkbox', 'radio', 'range', 'file', 'button', 'submit', 'reset'].includes(element.type)
      })
      .map((element) => ({
        name: element.getAttribute('aria-label') ?? element.id,
        size: Number.parseFloat(getComputedStyle(element).fontSize),
      }))
      .filter((field) => field.size < 16),
  )
}

for (const screen of SCREENS) {
  test(`A field a member types in is never small enough for a phone browser to zoom in, in ${screen.name} [spec: phone/typing-does-not-zoom]`, async ({
    page,
  }) => {
    await page.setViewportSize({ width: screen.width, height: screen.height })

    await page.goto('/settings#players')
    await expect(page.getByRole('textbox', { name: 'Server address' })).toBeVisible()
    expect(await smallFields(page), 'fields on Settings').toEqual([])

    await page.goto('/admin/notifications')
    await page.getByRole('button', { name: 'Add channel' }).first().click()
    await page.getByRole('button', { name: 'Telegram', exact: true }).click()
    await expect(page.getByRole('textbox', { name: 'Name' })).toBeVisible()
    expect(await smallFields(page), "fields in a channel's form").toEqual([])

    await page.context().clearCookies()
    await page.goto('/login')
    await expect(page.getByRole('textbox', { name: 'Email' })).toBeVisible()
    expect(await smallFields(page), 'fields on the sign-in page').toEqual([])
  })
}
