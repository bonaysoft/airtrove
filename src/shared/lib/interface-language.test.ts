import { afterEach, describe, expect, it, vi } from 'vitest'
import i18n, { browserLanguage, storedLanguage } from '@/app/i18n'
import { applyAccountLanguage } from './interface-language'

afterEach(() => vi.restoreAllMocks())

function browserSpeaks(language: string) {
  vi.spyOn(window.navigator, 'language', 'get').mockReturnValue(language)
}

describe('the interface language without a choice', () => {
  it('is Chinese in a Chinese browser and English in every other one [spec: languages/interface-follows-browser]', () => {
    for (const chinese of ['zh-CN', 'zh-TW', 'zh-Hant-HK', 'zh']) {
      browserSpeaks(chinese)
      expect(browserLanguage()).toBe('zh-CN')
    }
    for (const other of ['en-US', 'en-GB', 'ja-JP', 'fr-FR', 'de', '']) {
      browserSpeaks(other)
      expect(browserLanguage()).toBe('en-US')
    }
  })

  it('follows the browser for an account with no choice and nothing picked here', async () => {
    browserSpeaks('zh-TW')
    expect(applyAccountLanguage(null)).toBeNull()
    await vi.waitFor(() => expect(i18n.language).toBe('zh-CN'))
    expect(storedLanguage()).toBeNull()
  })

  it('takes the account’s choice over the browser and remembers it here', async () => {
    browserSpeaks('zh-CN')
    expect(applyAccountLanguage('en-US')).toBe('en-US')
    await vi.waitFor(() => expect(i18n.language).toBe('en-US'))
    expect(storedLanguage()).toBe('en-US')
  })
})
