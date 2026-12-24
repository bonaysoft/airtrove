import { describe, expect, it } from 'vitest'
import i18n from '@/app/i18n'

describe('storage folder change copy', () => {
  it('case 17 keeps the general notice in both languages and removes the playback sentence', () => {
    for (const language of ['zh-CN', 'en-US']) {
      expect(i18n.exists('storageEditFolderChangeNotice', { lng: language, fallbackLng: false })).toBe(true)
      expect(i18n.exists('storageEditFolderChangePlaybackNotice', { lng: language, fallbackLng: false })).toBe(false)
    }
  })
})
