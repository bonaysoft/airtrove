import { describe, expect, it } from 'vitest'
import { canResume, effectivePlayer, externalPlayerUrl, formatClock, isAppleMobile, timeLeft } from './players'

const ADDRESS = 'https://app.test/api/play-addresses/t-1/Dune Part Two.mkv?x=1&y=2'

describe('external players', () => {
  it('opens each external player through its documented URL scheme [spec: playback/external-players]', () => {
    const encoded = encodeURIComponent(ADDRESS)
    expect(externalPlayerUrl('iina', ADDRESS)).toBe(`iina://open?url=${encoded}`)
    expect(externalPlayerUrl('infuse', ADDRESS)).toBe(`infuse://x-callback-url/play?url=${encoded}`)
    expect(externalPlayerUrl('infuse', ADDRESS, { positionSeconds: 2760.8 })).toBe(
      `infuse://x-callback-url/play?url=${encoded}&position=2760`,
    )
    expect(externalPlayerUrl('vlc', ADDRESS, { appleMobile: true })).toBe(
      `vlc-x-callback://x-callback-url/stream?url=${encoded}`,
    )
    expect(externalPlayerUrl('vlc', ADDRESS)).toBeNull()

    expect(isAppleMobile({ userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0)', maxTouchPoints: 5 })).toBe(true)
    expect(isAppleMobile({ userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)', maxTouchPoints: 5 })).toBe(
      true,
    )
    expect(isAppleMobile({ userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)', maxTouchPoints: 0 })).toBe(
      false,
    )
  })

  it('falls back to IINA for a version the browser cannot play [spec: playback/player-switch]', () => {
    expect(effectivePlayer(undefined, true)).toBe('web')
    expect(effectivePlayer('web', false)).toBe('iina')
    expect(effectivePlayer('infuse', false)).toBe('infuse')
    expect(effectivePlayer('vlc', true)).toBe('vlc')
  })

  it('reads the clock and the time left [spec: playback/resume]', () => {
    expect(formatClock(3723)).toBe('1:02:03')
    expect(formatClock(83)).toBe('1:23')
    expect(formatClock(Number.NaN)).toBe('0:00')
    expect(timeLeft(46 * 60, 124 * 60)).toEqual({ hours: 1, minutes: 18 })
    expect(timeLeft(120, 130)).toEqual({ hours: 0, minutes: 1 })
    expect(canResume(10, 6000)).toBe(false)
    expect(canResume(600, 6000)).toBe(true)
    expect(canResume(5500, 6000)).toBe(false)
    expect(canResume(600, null)).toBe(true)
  })
})
