import { HttpResponse, http } from 'msw'
import { commands } from 'vitest/browser'
import { worker } from './msw-browser'
import { pageOf } from './pages'
import { renderRoutes } from './render-routes'

export const BOOK_KEY = 'airmeta:book:01a27b53-b461-7caa-a89c-92572d2c3d21'
export const CHAPTER_TWO = 'epubcfi(/6/4!/4/2/1:0)'
const STAMP = '2026-12-04T00:00:00.000Z'

export interface Highlight {
  id: string
  location: string
  quote: string
  color: string
  note: string | null
  chapter: string | null
}

export interface SavedPlace {
  location: string
  chapter: string | null
  fraction: number
}

interface HeldFile {
  key: string
  id: string
  title: string
  fileFormat: string
  body: Uint8Array
  contentType: string
  location?: string | null
}

export function holdBook(file: HeldFile) {
  const saves: SavedPlace[] = []
  const highlights: Highlight[] = []
  const fileBase = '/api/media-files'
  const bookBase = '/api/library-books'
  worker.use(
    http.get(`${fileBase}/${file.id}/content`, () =>
      HttpResponse.arrayBuffer(file.body.slice().buffer, { headers: { 'Content-Type': file.contentType } }),
    ),
    http.get(`${fileBase}/${file.id}/annotations`, () =>
      HttpResponse.json(
        pageOf(highlights.map((item) => ({ ...item, fileId: file.id, createdAt: STAMP, updatedAt: STAMP }))),
      ),
    ),
    http.post(`${fileBase}/${file.id}/annotations`, async ({ request }) => {
      const created = {
        id: crypto.randomUUID(),
        note: null,
        chapter: null,
        ...((await request.json()) as object),
      } as Highlight
      highlights.push(created)
      return HttpResponse.json({ ...created, fileId: file.id, createdAt: STAMP, updatedAt: STAMP }, { status: 201 })
    }),
    http.patch(`${fileBase}/${file.id}/annotations/:id`, async ({ params, request }) => {
      const at = highlights.findIndex((item) => item.id === params.id)
      highlights[at] = { ...highlights[at], ...((await request.json()) as object) }
      return HttpResponse.json({ ...highlights[at], fileId: file.id, createdAt: STAMP, updatedAt: STAMP })
    }),
    http.delete(`${fileBase}/${file.id}/annotations/:id`, ({ params }) => {
      highlights.splice(
        highlights.findIndex((item) => item.id === params.id),
        1,
      )
      return new HttpResponse(null, { status: 204 })
    }),
    http.put(`${bookBase}/:key/progress/ebook`, async ({ request }) => {
      const saved = (await request.json()) as SavedPlace
      saves.push(saved)
      return HttpResponse.json({ format: 'ebook', ...saved, chapter: saved.chapter ?? null, updatedAt: STAMP })
    }),
    http.get(`${bookBase}/:key`, ({ params }) =>
      params.key === file.key ? HttpResponse.json(libraryBook(file)) : new HttpResponse(null, { status: 404 }),
    ),
  )
  return { saves, highlights }
}

function libraryBook(file: HeldFile) {
  return {
    book: {
      mediaKey: file.key,
      title: file.title,
      authors: ['Airtrove'],
      firstPublishYear: 2026,
      coverUrl: null,
      subjects: [],
      formats: ['ebook'],
      progress: file.location
        ? [
            {
              format: 'ebook',
              fileId: file.id,
              location: file.location,
              fraction: 0.5,
              chapter: 'Chapter Two',
              updatedAt: STAMP,
            },
          ]
        : [],
      addedAt: STAMP,
    },
    files: [
      {
        id: file.id,
        format: 'ebook',
        fileFormat: file.fileFormat,
        partNumber: null,
        title: file.title,
        fileName: `${file.title}.${file.fileFormat}`,
        sizeBytes: file.body.length,
        contentUrl: `/api/media-files/${file.id}/content`,
        downloadUrl: `/api/media-files/${file.id}/content?download=1`,
      },
    ],
  }
}

export function openReader(key: string) {
  return renderRoutes(worker, `/books/${key.split(':')[2]}/read`)
}

export async function bookText(): Promise<string> {
  return (await commands.inBook("document.body?.innerText ?? ''")).join('\n')
}

export async function bookImagesSettled(): Promise<boolean> {
  const settled = await commands.inBook(
    'document.images.length > 0 && Array.from(document.images).every((image) => image.complete)',
  )
  return settled.some(Boolean)
}

export async function bookImageCount(): Promise<number> {
  return (await commands.inBook('document.images.length')).reduce<number>((sum, count) => sum + Number(count ?? 0), 0)
}

export async function bookFontSize(): Promise<string> {
  const sizes = await commands.inBook(
    "document.body?.innerText ? getComputedStyle(document.documentElement).fontSize : ''",
  )
  return String(sizes.find(Boolean) ?? '')
}

export async function readAloudMarked(): Promise<boolean> {
  return (await commands.inBook("CSS.highlights?.has('read-aloud') ?? false")).some(Boolean)
}

export const { selectInBook, tapInBook, clickInBook } = commands

export class FakeVoice {
  said: string[] = []
  #queue: SpeechSynthesisUtterance[] = []
  #current: SpeechSynthesisUtterance | null = null
  readonly #stepped: boolean

  constructor({ stepped = false }: { stepped?: boolean } = {}) {
    this.#stepped = stepped
  }

  get pending() {
    return this.#queue.length + (this.#current ? 1 : 0)
  }

  get speaking() {
    return this.#current !== null
  }

  speak(utterance: SpeechSynthesisUtterance) {
    this.#queue.push(utterance)
    if (!this.#current) queueMicrotask(() => this.#sayNext())
  }

  cancel() {
    this.#queue = []
    this.#current = null
  }

  finishSentence() {
    const utterance = this.#current
    if (!utterance) throw new Error('No sentence is being read.')
    this.said.push(utterance.text)
    this.#current = null
    utterance.onend?.(new Event('end') as SpeechSynthesisEvent)
    this.#sayNext()
  }

  #sayNext() {
    if (this.#current) return
    const utterance = this.#queue.shift()
    if (!utterance) return
    this.#current = utterance
    utterance.onstart?.(new Event('start') as SpeechSynthesisEvent)
    if (this.#stepped) return
    setTimeout(() => {
      if (this.#current === utterance) this.finishSentence()
    })
  }
}
