import { afterEach, describe, expect, test, vi } from 'vitest'
import { page, userEvent } from 'vitest/browser'
import {
  BOOK_KEY,
  bookFontSize,
  bookImageCount,
  bookImagesSettled,
  bookText,
  CHAPTER_TWO,
  clickInBook,
  FakeVoice,
  holdBook,
  openReader,
  readAloudMarked,
  selectInBook,
  tapInBook,
} from '@/test/book-reader-harness'
import { sampleCbz, sampleEpub, sampleFb2, samplePdf } from '@/test/book-samples'
import azw3Url from '@/test/fixtures/sample.azw3?url'
import mobiUrl from '@/test/fixtures/sample.mobi?url'

const FILE_ID = '44444444-4444-4444-8444-444444444444'

const readerHeader = () => [...document.querySelectorAll('header')].map((header) => header.textContent).join(' ')

function holdEpub(location: string | null) {
  return holdBook({
    key: BOOK_KEY,
    id: FILE_ID,
    title: 'Reader Sample',
    fileFormat: 'epub',
    body: sampleEpub(),
    contentType: 'application/epub+zip',
    location,
  })
}

async function openEpub(location: string | null, shows: string) {
  const held = holdEpub(location)
  const view = openReader(BOOK_KEY)
  await expect.poll(bookText, { timeout: 10_000 }).toContain(shows)
  return { ...held, view }
}

describe('reading an EPUB', () => {
  test('it opens where the member stopped, and a page turn saves the new place [spec: books/reading/read-in-browser]', async () => {
    const { saves } = await openEpub(CHAPTER_TWO, 'Chapter Two')
    await expect.element(page.getByText('Chapter Two', { exact: true })).toBeVisible()

    await page.getByRole('button', { name: 'Next page' }).click()
    await expect.poll(() => saves.at(-1)?.chapter, { timeout: 5_000 }).toBe('Chapter Two')
    expect(saves.at(-1)?.location).toMatch(/^epubcfi\(\/6\/4!/)
    expect(saves.at(-1)?.fraction).toBeGreaterThan(0)
  })

  test('a saved place the file no longer has opens it at its start [spec: books/reading/read-in-browser]', async () => {
    await openEpub('epubcfi(/6/40!/4/2/1:0)', 'First chapter text.')
    await expect
      .element(page.getByText('This book could not open. You can download it instead.'))
      .not.toBeInTheDocument()
  })

  test("the book's own scripts never run [spec: books/reading/book-scripts-blocked]", async () => {
    await openEpub(null, 'First chapter text.')
    await expect.poll(bookImagesSettled).toBe(true)
    expect((window.top as unknown as { bookScript?: string }).bookScript).toBeUndefined()
    expect((window as unknown as { bookScript?: string }).bookScript).toBeUndefined()
  })

  test('the contents and a footnote move around the book [spec: books/reading/reader-navigation]', async () => {
    await openEpub(null, 'First chapter text.')
    await page.getByRole('button', { name: 'Contents' }).click()
    const contents = page.getByRole('navigation', { name: 'Contents' })
    await expect
      .poll(() =>
        contents
          .getByRole('button')
          .elements()
          .map((item) => item.textContent),
      )
      .toEqual(['Chapter One', 'Chapter Two', 'Chapter Three'])
    await contents.getByRole('button', { name: 'Chapter Three' }).click()
    await expect.poll(bookText).toContain('The keeper climbed')
    await expect.poll(readerHeader).toContain('Chapter Three')

    await clickInBook('a[href*="n1"]')
    const note = page.getByRole('dialog', { name: 'Note' })
    await expect.poll(bookText).toContain('The lamp burned whale oil.')
    await expect.element(note).toBeVisible()
    await userEvent.keyboard('{Escape}')
    await expect.element(note).not.toBeInTheDocument()
    await expect.poll(bookText).toContain('The keeper climbed')
  })

  test('a search of the whole book and the progress bar move around it [spec: books/reading/reader-navigation]', async () => {
    await openEpub(null, 'First chapter text.')
    await page.getByRole('button', { name: 'Search in book' }).click()
    await page.getByRole('searchbox', { name: 'Search in book' }).fill('paragraph 42')
    await userEvent.keyboard('{Enter}')
    await expect.element(page.getByText('1 match')).toBeVisible()
    await page.getByRole('button', { name: /paragraph 42/ }).click()
    await expect.poll(bookText).toContain('Second chapter paragraph 42')

    await page.getByRole('slider', { name: 'Reading progress' }).fill('0')
    await expect.poll(bookText).toContain('First chapter text.')
  })

  test('reading settings lay the book out at once and stay for the next visit [spec: books/reading/reading-settings]', async () => {
    const { view } = await openEpub(CHAPTER_TWO, 'Chapter Two')
    await page.getByRole('button', { name: 'Reading settings' }).click()
    await page.getByRole('button', { name: 'Larger text' }).click()
    await page.getByRole('button', { name: 'Larger text' }).click()
    await page.getByRole('button', { name: 'Loose' }).click()
    await page.getByRole('button', { name: 'Scroll' }).click()
    await expect.poll(bookFontSize).toBe('20.8px')
    await expect.element(page.getByRole('button', { name: 'Next page' })).not.toBeInTheDocument()

    view.unmount()
    openReader(BOOK_KEY)
    await expect.poll(bookText, { timeout: 10_000 }).toContain('Chapter Two')
    await expect.poll(bookFontSize).toBe('20.8px')
    await expect.element(page.getByRole('button', { name: 'Next page' })).not.toBeInTheDocument()
  })
})

describe('highlights and notes', () => {
  test('a selected passage is highlighted and given a note [spec: books/reading/highlights-and-notes]', async () => {
    const { highlights } = await openEpub(CHAPTER_TWO, 'Second chapter paragraph 1,')
    await selectInBook('Second chapter paragraph 1,')
    await page.getByRole('button', { name: 'Highlight: green' }).click()
    await expect.poll(() => highlights.length).toBe(1)
    expect(highlights[0]).toMatchObject({
      quote: 'Second chapter paragraph 1,',
      color: 'green',
      chapter: 'Chapter Two',
    })

    const menu = page.getByRole('toolbar', { name: 'Highlights & notes' })
    await expect
      .poll(async () => {
        await tapInBook('chapter paragraph 1,')
        return menu.query() !== null
      })
      .toBe(true)
    await expect.element(menu.getByRole('button', { name: 'Highlight: green' })).toHaveAttribute('aria-pressed', 'true')
    await menu.getByRole('button', { name: 'Edit note' }).click()
    await page.getByRole('textbox', { name: 'Add note' }).fill('Where it all begins')
    await page.getByRole('button', { name: 'Save' }).click()
    await expect.poll(() => highlights[0]?.note).toBe('Where it all begins')
  })

  test('the list of highlights goes back to a passage and removes it [spec: books/reading/highlights-and-notes]', async () => {
    const { highlights } = holdEpub(null)
    highlights.push({
      id: 'highlight-1',
      location: 'epubcfi(/6/4!/4/4,/1:0,/1:27)',
      quote: 'Second chapter paragraph 1,',
      color: 'green',
      note: 'Where it all begins',
      chapter: 'Chapter Two',
    })
    openReader(BOOK_KEY)
    await expect.poll(bookText, { timeout: 10_000 }).toContain('First chapter text.')

    await page.getByRole('button', { name: 'Highlights & notes' }).click()
    const list = page.getByRole('list', { name: 'Highlights & notes' })
    await expect.element(list).toHaveTextContent('Where it all begins')
    await list.getByRole('button', { name: /Second chapter paragraph 1,/ }).click()
    await expect.poll(bookText).toContain('Second chapter paragraph 1,')

    await page.getByRole('button', { name: 'Highlights & notes' }).click()
    await list.getByRole('button', { name: 'Remove highlight' }).click()
    await expect.poll(() => highlights.length).toBe(0)
    await expect.element(page.getByText('Select some text to highlight it or add a note.')).toBeVisible()
  })
})

describe('reading aloud', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  async function readAloud(voice = new FakeVoice()) {
    vi.stubGlobal('speechSynthesis', voice)
    await openEpub(null, 'First chapter text.')
    await page.getByRole('button', { name: 'Read aloud' }).click()
    const bar = page.getByRole('toolbar', { name: 'Read aloud' })
    await expect.element(bar).toBeVisible()
    return { voice, bar }
  }

  test('the book is read sentence by sentence, marked as it goes and on into the next chapter [spec: books/reading/read-aloud]', async () => {
    const { voice } = await readAloud()
    await expect.poll(() => voice.said).toContain('First chapter text.')
    await expect.poll(() => voice.said, { timeout: 10_000 }).toContain('Chapter Two')
    await expect.poll(readAloudMarked).toBe(true)
    await expect.poll(readerHeader).toContain('Chapter Two')
  })

  test('reading aloud pauses, resumes and stops [spec: books/reading/read-aloud]', async () => {
    const { voice, bar } = await readAloud(new FakeVoice({ stepped: true }))
    await expect.poll(() => voice.speaking).toBe(true)
    voice.finishSentence()

    await bar.getByRole('button', { name: 'Pause reading aloud' }).click()
    expect(voice.pending).toBe(0)
    await bar.getByRole('button', { name: 'Resume reading aloud' }).click()
    await expect.poll(() => voice.speaking).toBe(true)
    voice.finishSentence()
    expect(voice.said).toHaveLength(2)

    await bar.getByRole('button', { name: 'Stop reading aloud' }).click()
    await expect.element(bar).not.toBeInTheDocument()
    expect(voice.pending).toBe(0)
    await expect.poll(readAloudMarked).toBe(false)
  })
})

test('a PDF has its outline as contents, a search of its text and a page bar [spec: books/reading/reader-navigation]', async () => {
  const key = 'airmeta:book:01a27b53-b461-7caa-a89c-92572d2c3d22'
  holdBook({
    key,
    id: '55555555-5555-4555-8555-555555555555',
    title: 'PDF Sample',
    fileFormat: 'pdf',
    body: samplePdf(),
    contentType: 'application/pdf',
  })
  openReader(key)
  const pageLabel = page.getByTestId('pdf-page-number')
  await expect.element(pageLabel, { timeout: 10_000 }).toHaveTextContent('Page 1 of 3')

  await page.getByRole('button', { name: 'Contents' }).click()
  await page.getByRole('navigation', { name: 'Contents' }).getByRole('button', { name: 'Closing' }).click()
  await expect.element(pageLabel).toHaveTextContent('Page 3 of 3')
  await expect.poll(readerHeader).toContain('Closing')

  await page.getByRole('button', { name: 'Search in book' }).click()
  await page.getByRole('searchbox', { name: 'Search in book' }).fill('lighthouse')
  await userEvent.keyboard('{Enter}')
  await expect.element(page.getByText('1 match')).toBeVisible()
  await page.getByRole('button', { name: /mentions a lighthouse/ }).click()
  await expect.element(pageLabel).toHaveTextContent('Page 2 of 3')

  await page.getByRole('slider', { name: 'Reading progress' }).fill('1')
  await expect.element(pageLabel).toHaveTextContent('Page 1 of 3')
})

function holdFile(format: string, body: Uint8Array) {
  const key = `airmeta:book:01a27b53-b461-7caa-a89c-${String(format.charCodeAt(0)).padStart(12, '0')}`
  holdBook({
    key,
    id: `66666666-6666-4666-8666-${String(format.charCodeAt(0)).padStart(12, '0')}`,
    title: `${format.toUpperCase()} Sample`,
    fileFormat: format,
    body,
    contentType: 'application/octet-stream',
  })
  return key
}

async function fixture(url: string): Promise<Uint8Array> {
  return new Uint8Array(await (await fetch(url)).arrayBuffer())
}

for (const [format, load, first, chapterTwo, second] of [
  [
    'mobi',
    () => fixture(mobiUrl),
    'The first Kindle chapter begins here.',
    'Kindle Chapter Two',
    'mentions an observatory',
  ],
  [
    'azw3',
    () => fixture(azw3Url),
    'The first Kindle chapter begins here.',
    'Kindle Chapter Two',
    'mentions an observatory',
  ],
  [
    'fb2',
    async () => sampleFb2(),
    'The first FictionBook chapter begins here.',
    'Fiction Chapter Two',
    'mentions a harbour',
  ],
] as const) {
  test(`a ${format.toUpperCase()} book opens in the reader with its contents [spec: books/reading/read-in-browser]`, async () => {
    openReader(holdFile(format, await load()))
    await expect.poll(bookText, { timeout: 10_000 }).toContain(first)
    await page.getByRole('button', { name: 'Contents' }).click()
    await page.getByRole('navigation', { name: 'Contents' }).getByRole('button', { name: chapterTwo }).click()
    await expect.poll(bookText).toContain(second)
  })
}

test('a CBZ comic opens page by page in the reader [spec: books/reading/read-in-browser]', async () => {
  openReader(holdFile('cbz', await sampleCbz()))
  await expect.poll(bookImageCount, { timeout: 10_000 }).toBeGreaterThan(0)
  await expect.element(page.getByRole('button', { name: 'Reading settings' })).not.toBeInTheDocument()
  const percent = page.getByTestId('reader-percent')
  await expect.element(percent).toBeVisible()
  const before = percent.element().textContent
  await page.getByRole('button', { name: 'Next page' }).click()
  await expect.poll(() => percent.element().textContent).not.toBe(before)
})
