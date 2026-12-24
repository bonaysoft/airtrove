import type { FoliateView } from 'foliate-js/view.js'

export interface SpokenSentence {
  mark: string | null
  text: string
}

const SSML_NS = 'http://www.w3.org/2001/10/synthesis'
const XML_NS = 'http://www.w3.org/XML/1998/namespace'

export function ssmlToSentences(ssml: string): { lang: string | null; sentences: SpokenSentence[] } {
  const doc = new DOMParser().parseFromString(ssml, 'application/xml')
  const root = doc.documentElement
  if (!root || doc.getElementsByTagNameNS('*', 'parsererror').length > 0) return { lang: null, sentences: [] }
  const sentences: SpokenSentence[] = [{ mark: null, text: '' }]
  const walk = (node: Node) => {
    for (const child of Array.from(node.childNodes)) {
      if (child.nodeType === Node.TEXT_NODE) sentences[sentences.length - 1].text += child.nodeValue ?? ''
      else if (child.nodeType === Node.ELEMENT_NODE) {
        const element = child as Element
        if (element.localName === 'mark' && (element.namespaceURI === SSML_NS || !element.namespaceURI)) {
          sentences.push({ mark: element.getAttribute('name'), text: '' })
        } else walk(element)
      }
    }
  }
  walk(root)
  return {
    lang: root.getAttributeNS(XML_NS, 'lang') || root.getAttribute('xml:lang') || null,
    sentences: sentences
      .map((sentence) => ({ ...sentence, text: sentence.text.replace(/\s+/g, ' ').trim() }))
      .filter((sentence) => sentence.text.length > 0),
  }
}

export type ReadAloudState = 'idle' | 'playing' | 'paused'

export function speechOf(scope: typeof globalThis = globalThis): SpeechSynthesis | null {
  return 'speechSynthesis' in scope && typeof scope.SpeechSynthesisUtterance === 'function'
    ? scope.speechSynthesis
    : null
}

const HIGHLIGHT_NAME = 'read-aloud'

export function readAloudStyle(color: string): string {
  return `::highlight(${HIGHLIGHT_NAME}) { background-color: color-mix(in srgb, ${color} 45%, transparent); }`
}

type HighlightWindow = Window & {
  Highlight?: new (...ranges: Range[]) => unknown
  CSS?: { highlights?: Map<string, unknown> }
}

export class ReadAloud {
  #view: FoliateView
  #speech: SpeechSynthesis
  #onState: (state: ReadAloudState) => void
  #rate = 1
  #run = 0
  #state: ReadAloudState = 'idle'
  #painted: HighlightWindow | null = null

  constructor(view: FoliateView, speech: SpeechSynthesis, onState: (state: ReadAloudState) => void) {
    this.#view = view
    this.#speech = speech
    this.#onState = onState
  }

  get state() {
    return this.#state
  }

  setRate(rate: number) {
    this.#rate = rate
  }

  async play() {
    if (this.#state === 'paused' && this.#view.tts) return this.#speak(this.#view.tts.resume())
    await this.#ready()
    const range = this.#view.lastLocation?.range
    const tts = this.#view.tts
    if (!tts) return
    return this.#speak(range ? (tts.from(range) ?? tts.start()) : tts.start())
  }

  pause() {
    if (this.#state !== 'playing') return
    this.#run += 1
    this.#speech.cancel()
    this.#setState('paused')
  }

  async skip(direction: 1 | -1) {
    if (this.#state === 'idle') await this.#ready()
    const tts = this.#view.tts
    if (!tts) return
    return this.#speak(direction > 0 ? tts.next() : (tts.prev() ?? tts.start()))
  }

  stop() {
    this.#run += 1
    this.#speech.cancel()
    this.#unpaint()
    this.#setState('idle')
  }

  async #ready() {
    await this.#view.initTTS('sentence', (range) => this.#highlight(range))
  }

  async #speak(ssml: string | undefined): Promise<void> {
    const run = ++this.#run
    this.#speech.cancel()
    if (!ssml) return this.#nextSection(run)
    const { lang, sentences } = ssmlToSentences(ssml)
    if (sentences.length === 0) return this.#speak(this.#view.tts?.next())
    this.#setState('playing')
    sentences.forEach((sentence, index) => {
      const utterance = new SpeechSynthesisUtterance(sentence.text)
      utterance.rate = this.#rate
      if (lang) utterance.lang = lang
      utterance.onstart = () => {
        if (run === this.#run && sentence.mark !== null) this.#view.tts?.setMark(sentence.mark)
      }
      if (index === sentences.length - 1) {
        utterance.onend = () => {
          if (run === this.#run) void this.#speak(this.#view.tts?.next())
        }
      }
      utterance.onerror = (event) => {
        if (run === this.#run && event.error !== 'canceled' && event.error !== 'interrupted') this.stop()
      }
      this.#speech.speak(utterance)
    })
  }

  async #nextSection(run: number) {
    const renderer = this.#view.renderer
    const before = renderer.getContents?.()[0]?.index
    await renderer.nextSection?.()
    if (run !== this.#run) return
    if (renderer.getContents?.()[0]?.index === before) return this.stop()
    await this.#ready()
    if (run !== this.#run) return
    return this.#speak(this.#view.tts?.start())
  }

  #highlight(range: Range) {
    const container = range.startContainer
    const win = (container.ownerDocument ?? (container as Document)).defaultView as HighlightWindow | null
    const registry = win?.CSS?.highlights
    if (win && registry && win.Highlight) {
      registry.set(HIGHLIGHT_NAME, new win.Highlight(range))
      this.#painted = win
      void this.#view.renderer.scrollToAnchor?.(range)
    } else void this.#view.renderer.scrollToAnchor?.(range, true)
  }

  #unpaint() {
    this.#painted?.CSS?.highlights?.delete(HIGHLIGHT_NAME)
    this.#painted = null
  }

  #setState(state: ReadAloudState) {
    if (this.#state === state) return
    this.#state = state
    this.#onState(state)
  }
}
