import { describe, expect, it } from 'vitest'
import { SECRET_SITE_SETTING_KEYS, siteSettingSchemas } from './settings'

describe('music source proxies setting [spec: music/get/qq-music-source]', () => {
  it('holds one proxy address per music service and is stored sealed', () => {
    const schema = siteSettingSchemas.music_source_proxies
    expect(schema.parse({ qqmusic: 'socks5://listener:secret@203.0.113.9:1080' })).toEqual({
      qqmusic: 'socks5://listener:secret@203.0.113.9:1080',
    })
    expect(schema.safeParse({ qqmusic: '' }).success).toBe(false)
    expect(SECRET_SITE_SETTING_KEYS).toContain('music_source_proxies')
  })
})
