import type { FoliateTTS, FoliateView } from 'foliate-js/view.js'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ReadAloud, type ReadAloudState, speechOf, ssmlToSentences } from './read-aloud'

const SSML = 'http://www.w3.org/2001/10/synthesis'
const block = (lang: string, ...sentences: Array<[string, string]>) =>
  `<speak xmlns="${SSML}" xml:lang="${lang}">${sentences.map(([mark, text]) => `<mark name="${mark}"/>${text}`).join('')}</speak>`

describe('ssmlToSentences', () => {
  it('splits a block at its marks, keeping its language and the text of nested elements', () => {
    expect(
      ssmlToSentences(
        `<speak xmlns="${SSML}" xml:lang="zh-CN"><mark name="0"/>第一句。 <lang xml:lang="en"><mark name="1"/>Second <emphasis>one</emphasis>.</lang><mark name="2"/>  </speak>`,
      ),
    ).toEqual({
      lang: 'zh-CN',
      sentences: [
        { mark: '0', text: '第一句。' },
        { mark: '1', text: 'Second one.' },
      ],
    })
  })

  it('keeps words before the first mark, and reads nothing from markup that does not parse', () => {
    expect(ssmlToSentences(`<speak xmlns="${SSML}">Lead in <mark name="0"/>then.</speak>`)).toEqual({
      lang: null,
      sentences: [
        { mark: null, text: 'Lead in' },
        { mark: '0', text: 'then.' },
      ],
    })
    expect(ssmlToSentences('<speak><mark></speak>').sentences).toEqual([])
  })
})

class FakeSpeech {
  queue: SpeechSynthesisUtterance[] = []
  spoken: string[] = []
  cancel = vi.fn(() => {
    const dropped = this.queue
    this.queue = []
    for (const utterance of dropped) utterance.onerror?.({ error: 'canceled' } as SpeechSynthesisErrorEvent)
  })
  speak(utterance: SpeechSynthesisUtterance) {
    this.queue.push(utterance)
  }
  say() {
    const utterance = this.queue.shift()
    if (!utterance) return null
    this.spoken.push(utterance.text)
    utterance.onstart?.({} as SpeechSynthesisEvent)
    utterance.onend?.({} as SpeechSynthesisEvent)
    return utterance
  }
}

class FakeUtterance {
  text: string
  rate = 1
  lang = ''
  onstart: ((event: SpeechSynthesisEvent) => void) | null = null
  onend: ((event: SpeechSynthesisEvent) => void) | null = null
  onerror: ((event: SpeechSynthesisErrorEvent) => void) | null = null
  constructor(text: string) {
    this.text = text
  }
}

function book() {
  const sections = [
    [block('en', ['0', 'One a.'], ['1', 'One b.']), block('en', ['0', 'Two.'])],
    [block('en', ['0', 'Three.']), block('en', ['0', 'Four.'])],
  ]
  let section = 0
  let at = -1
  const marks: string[] = []
  const highlight = { current: null as ((range: Range) => void) | null }
  const tts: FoliateTTS = {
    doc: document,
    start: () => {
      at = 0
      return sections[section][at]
    },
    resume: () => sections[section][Math.max(at, 0)],
    next: () => {
      at += 1
      return sections[section][at]
    },
    prev: () => {
      if (at <= 0) return undefined
      at -= 1
      return sections[section][at]
    },
    from: () => {
      at = 1
      return sections[section][at]
    },
    setMark: (mark) => {
      marks.push(`${section}:${at}:${mark}`)
      highlight.current?.(document.createRange())
    },
  }
  const scrolled: Array<boolean | undefined> = []
  const view = {
    tts: undefined as FoliateTTS | undefined,
    lastLocation: null as { range?: Range } | null,
    initTTS: vi.fn(async (_granularity: string, paint: (range: Range) => void) => {
      highlight.current = paint
      view.tts = tts
    }),
    renderer: {
      getContents: () => [{ doc: document, index: section }],
      nextSection: async () => {
        if (section < sections.length - 1) {
          section += 1
          at = -1
        }
      },
      scrollToAnchor: async (_range: Range, select?: boolean) => {
        scrolled.push(select)
      },
    },
  }
  return { view: view as unknown as FoliateView & typeof view, marks, scrolled }
}

beforeEach(() => vi.stubGlobal('SpeechSynthesisUtterance', FakeUtterance))
afterEach(() => vi.unstubAllGlobals())

describe('ReadAloud', () => {
  it('reads from the passage on screen, sentence by sentence, marking each, and on into the next section', async () => {
    const { view, marks, scrolled } = book()
    view.lastLocation = { range: document.createRange() }
    const speech = new FakeSpeech()
    const states: ReadAloudState[] = []
    const voice = new ReadAloud(view, speech as unknown as SpeechSynthesis, (state) => states.push(state))
    voice.setRate(1.5)
    await voice.play()
    expect(view.initTTS).toHaveBeenCalledWith('sentence', expect.any(Function))
    expect(speech.queue.map((item) => [item.text, item.rate, item.lang])).toEqual([['Two.', 1.5, 'en']])

    speech.say()
    await vi.waitFor(() => expect(speech.queue.map((item) => item.text)).toEqual(['Three.']))
    speech.say()
    await vi.waitFor(() => expect(speech.queue.map((item) => item.text)).toEqual(['Four.']))
    speech.say()
    await vi.waitFor(() => expect(voice.state).toBe('idle'))
    expect(speech.spoken).toEqual(['Two.', 'Three.', 'Four.'])
    expect(marks).toEqual(['0:1:0', '1:0:0', '1:1:0'])
    expect(scrolled).toEqual([true, true, true])
    expect(states).toEqual(['playing', 'idle'])
  })

  it('pauses and goes on from the same block, skips back and forth, and stops on a speech error', async () => {
    const { view, marks } = book()
    const speech = new FakeSpeech()
    const voice = new ReadAloud(view, speech as unknown as SpeechSynthesis, () => undefined)
    await voice.play()
    expect(speech.queue.map((item) => item.text)).toEqual(['One a.', 'One b.'])
    speech.say()

    voice.pause()
    expect(voice.state).toBe('paused')
    expect(speech.queue).toEqual([])
    await voice.play()
    expect(speech.queue.map((item) => item.text)).toEqual(['One a.', 'One b.'])

    await voice.skip(1)
    expect(speech.queue.map((item) => item.text)).toEqual(['Two.'])
    await voice.skip(-1)
    expect(speech.queue.map((item) => item.text)).toEqual(['One a.', 'One b.'])
    await voice.skip(-1)
    expect(speech.queue.map((item) => item.text)).toEqual(['One a.', 'One b.'])
    expect(marks).toEqual(['0:0:0'])

    speech.queue[0].onerror?.({ error: 'synthesis-failed' } as SpeechSynthesisErrorEvent)
    expect(voice.state).toBe('idle')
    expect(speech.cancel).toHaveBeenCalled()
  })

  it('marks the sentence in the theme colour where the browser paints highlights', async () => {
    const { view, scrolled } = book()
    const registry = new Map<string, unknown>()
    class FakeHighlight {
      constructor(readonly range: Range) {}
    }
    Object.assign(window, { Highlight: FakeHighlight, CSS: { ...window.CSS, highlights: registry } })
    try {
      const speech = new FakeSpeech()
      const voice = new ReadAloud(view, speech as unknown as SpeechSynthesis, () => undefined)
      await voice.play()
      speech.say()
      expect(registry.get('read-aloud')).toBeInstanceOf(FakeHighlight)
      expect(scrolled).toEqual([undefined])
      voice.stop()
      expect(registry.has('read-aloud')).toBe(false)
    } finally {
      Reflect.deleteProperty(window, 'Highlight')
    }
  })

  it('finds no speech in a browser without it', () => {
    expect(speechOf({} as typeof globalThis)).toBeNull()
    const speech = {} as SpeechSynthesis
    expect(speechOf({ speechSynthesis: speech, SpeechSynthesisUtterance: FakeUtterance } as never)).toBe(speech)
  })
})
