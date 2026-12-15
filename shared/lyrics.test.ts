import { describe, expect, it } from 'vitest'
import { isSyncedLyrics, lyricLineAt, parseLyrics } from './lyrics'

describe('lyrics lines', () => {
  it('reads LRC into timed lines in order, dropping tags and expanding repeated stamps', () => {
    const lines = parseLyrics(
      '﻿[ti:逆光]\n[ar:孙燕姿]\n[00:24.36]也许我一直害怕有答案\r\n[01:03.5][00:30]chorus\n[00:05.50]\nnot timed\n[00:40:25]colon',
    )
    expect(lines).toEqual([
      { startMs: 5500, text: '' },
      { startMs: 24360, text: '也许我一直害怕有答案' },
      { startMs: 30000, text: 'chorus' },
      { startMs: 40250, text: 'colon' },
      { startMs: 63500, text: 'chorus' },
    ])
  })

  it('applies an LRC offset, never before the start', () => {
    expect(parseLyrics('[offset:500]\n[00:01.00]a\n[00:00.20]b')).toEqual([
      { startMs: 0, text: 'b' },
      { startMs: 500, text: 'a' },
    ])
    expect(parseLyrics('[offset:-250]\n[00:01.000]a')).toEqual([{ startMs: 1250, text: 'a' }])
  })

  it('keeps plain lyrics as untimed lines without leading or trailing blank lines', () => {
    expect(parseLyrics('\n\nfirst  \n\nsecond\n\n')).toEqual([
      { startMs: null, text: 'first' },
      { startMs: null, text: '' },
      { startMs: null, text: 'second' },
    ])
  })

  it('counts lyrics as synced only when a timed line has words', () => {
    expect(isSyncedLyrics('[00:01.00]words')).toBe(true)
    expect(isSyncedLyrics('[ti:title]\n[00:01.00]\nwords')).toBe(false)
    expect(isSyncedLyrics('plain')).toBe(false)
  })

  it('finds the line being sung at a position', () => {
    const lines = parseLyrics('[00:01.00]a\n[00:02.00]b\n[00:03.00]c')
    expect(lyricLineAt(lines, 0)).toBe(-1)
    expect(lyricLineAt(lines, 1000)).toBe(0)
    expect(lyricLineAt(lines, 2999)).toBe(1)
    expect(lyricLineAt(lines, 60_000)).toBe(2)
    expect(lyricLineAt(parseLyrics('plain'), 5000)).toBe(-1)
  })
})
