import { describe, expect, it } from 'vitest'
import {
  bufferedShares,
  commandForKey,
  inIntro,
  nextInCycle,
  nextUpStart,
  pictureBottomInset,
  rateLabel,
  stepRate,
} from './player-model'

const key = (value: string, modifiers: Partial<KeyboardEvent> = {}) =>
  commandForKey({ key: value, metaKey: false, ctrlKey: false, altKey: false, ...modifiers })

describe('player model', () => {
  it("maps the player's keys to its commands [spec: playback/keyboard]", () => {
    expect([' ', 'k', 'K'].map((value) => key(value))).toEqual(Array(3).fill({ type: 'toggle-play' }))
    expect(key('ArrowLeft')).toEqual({ type: 'seek-by', seconds: -10 })
    expect(key('j')).toEqual({ type: 'seek-by', seconds: -10 })
    expect(key('ArrowRight')).toEqual({ type: 'seek-by', seconds: 10 })
    expect(key('L')).toEqual({ type: 'seek-by', seconds: 10 })
    expect(key('ArrowUp')).toEqual({ type: 'volume-by', delta: 0.1 })
    expect(key('ArrowDown')).toEqual({ type: 'volume-by', delta: -0.1 })
    expect(key('m')).toEqual({ type: 'toggle-mute' })
    expect(key('f')).toEqual({ type: 'toggle-fullscreen' })
    expect(key('c')).toEqual({ type: 'cycle-subtitles' })
    expect(key('n')).toEqual({ type: 'next-episode' })
    expect(key('s')).toEqual({ type: 'skip-intro' })
    expect(key('Escape')).toEqual({ type: 'escape' })
    expect(key('0')).toEqual({ type: 'seek-to-share', share: 0 })
    expect(key('7')).toEqual({ type: 'seek-to-share', share: 0.7 })
    expect(key('>')).toEqual({ type: 'speed', direction: 'up' })
    expect(key('<')).toEqual({ type: 'speed', direction: 'down' })
    expect(key('x')).toBeNull()
    expect(key('5', { ctrlKey: true })).toBeNull()
    expect(key(' ', { metaKey: true })).toBeNull()
    expect(key('f', { ctrlKey: true })).toBeNull()
    expect(key('k', { altKey: true })).toBeNull()
  })

  it('shows Skip intro during the opening, and offers the next episode at the credits [spec: playback/next-episode]', () => {
    const intro = { start: 30, end: 90 }
    expect(inIntro(29, intro)).toBe(false)
    expect(inIntro(45, intro)).toBe(true)
    expect(inIntro(89.5, intro)).toBe(false)
    expect(inIntro(45, null)).toBe(false)

    expect(nextUpStart(3000, { start: 2900, end: 3000 })).toBe(2900)
    expect(nextUpStart(3000, null)).toBe(2970)
    expect(nextUpStart(40, null)).toBeNull()
    expect(nextUpStart(Number.NaN, null)).toBeNull()
  })

  it('reads buffered stretches as shares and cycles subtitles', () => {
    const ranges: Array<[number, number]> = [
      [0, 20],
      [50, 300],
    ]
    expect(bufferedShares(ranges, 200)).toEqual([
      [0, 0.1],
      [0.25, 1],
    ])
    expect(bufferedShares(ranges, Number.NaN)).toEqual([])
    expect(nextInCycle(['off', '0', '1'], '1')).toBe('off')
    expect(nextInCycle(['off', '0'], 'off')).toBe('0')
    expect(nextInCycle([], 'off')).toBe('off')
  })

  it('steps through the offered speeds [spec: playback/speed]', () => {
    const rates = [0.5, 0.75, 1, 1.25, 1.5, 2]
    expect(stepRate(rates, 1, 'up')).toBe(1.25)
    expect(stepRate(rates, 1, 'down')).toBe(0.75)
    expect(stepRate(rates, 2, 'up')).toBe(2)
    expect(stepRate(rates, 0.5, 'down')).toBe(0.5)
    expect(stepRate(rates, 1.1, 'up')).toBe(1.25)
    expect(rateLabel(1)).toBe('')
    expect(rateLabel(1.5)).toBe('1.5×')
    expect(rateLabel(0.75)).toBe('0.75×')
  })
})

describe('pictureBottomInset', () => {
  it('is the band under a wide picture on an upright screen, and nothing when the picture fills the height', () => {
    expect(pictureBottomInset({ width: 400, height: 800 }, { width: 1920, height: 1080 })).toBeCloseTo(287.5)
    expect(pictureBottomInset({ width: 1600, height: 900 }, { width: 1920, height: 1080 })).toBe(0)
    expect(pictureBottomInset({ width: 1600, height: 900 }, { width: 1080, height: 1920 })).toBe(0)
    expect(pictureBottomInset({ width: 400, height: 800 }, { width: 0, height: 0 })).toBe(0)
  })
})
