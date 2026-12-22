import { describe, expect, it } from 'vitest'
import {
  compareParts,
  isAudiobookFile,
  isBookChapter,
  isEbookFile,
  placeBookFile,
  readPartNumber,
  readPartTitle,
  scannedBookFormat,
} from './book-file'

describe('book files', () => {
  it('keeps only ebook files for an ebook request and audio for an audiobook one [spec: books/pages/two-formats]', () => {
    expect(placeBookFile('Liu Cixin/The Three-Body Problem (2008)/The Three-Body Problem.EPUB', 'ebook')).toEqual({
      format: 'ebook',
      fileFormat: 'epub',
      partNumber: null,
      title: 'The Three-Body Problem',
    })
    expect(placeBookFile('Liu Cixin/The Three-Body Problem (2008)/Three-Body.pdf', 'ebook')?.fileFormat).toBe('pdf')
    expect(placeBookFile('Liu Cixin/The Three-Body Problem (2008)/Three-Body.fbz', 'ebook')?.fileFormat).toBe('fbz')
    expect(placeBookFile('Liu/01 - Chapter.mp3', 'ebook')).toBeNull()
    expect(placeBookFile('Liu/cover.jpg', 'audiobook')).toBeNull()
    expect(placeBookFile('Liu/book.epub', 'audiobook')).toBeNull()
    expect(placeBookFile('Liu Cixin/The Three-Body Problem (2008)/The Three-Body Problem.m4b', 'audiobook')).toEqual({
      format: 'audiobook',
      fileFormat: 'm4b',
      partNumber: null,
      title: 'The Three-Body Problem',
    })
  })

  it('requires a chapter marker or an unqualified part number [spec: books/filing/file-names-the-book]', () => {
    for (const name of [
      'Disc 01 of 11.mp3',
      '第12章.mp3',
      '第十二章.mp3',
      '01.mp3',
      '01 - Chapter 1.mp3',
      'Chapter 02.mp3',
      'Chapter 02 of 03.mp3',
      '０２ - Chapter ２.mp3',
      '01 [9780441013593].mp3',
    ]) {
      expect(isBookChapter(name)).toBe(true)
    }
    for (const name of [
      'Austen, Jane -- Emma -- Disc 01 of 13.mp3',
      '1984.m4b',
      '01 - Emma.mp3',
      '01 - Chapter 2.mp3',
      '00.mp3',
      'Chapter 3 of 2.mp3',
      'Chapter 2 of 3 - The Test.mp3',
      '02 - Ch. 02: Emma.mp3',
      'Chapter 02 Dune Messiah.mp3',
      '第十二章 - 其他作者 - 其他作品.mp3',
      '第十二章 沙丘救世主.mp3',
      '第12章活着.mp3',
      'Chapter 1 -- Other Author -- Emma.mp3',
      '01 - Another Author -- Emma.mp3',
      'Atomic Habits.mp3',
      'Disc 01 - Emma.mp3',
    ]) {
      expect(isBookChapter(name)).toBe(false)
    }
  })

  it('reads the order and chapter name of an audio part', () => {
    expect(readPartNumber('TBP/03 - Red Coast.mp3')).toBe(3)
    expect(readPartNumber('TBP/CD2/01 - Red Coast.mp3')).toBe(2001)
    expect(readPartNumber('三体/第12章 红岸之一.mp3')).toBe(12)
    expect(readPartNumber('TBP/Chapter 7.mp3')).toBe(7)
    expect(readPartNumber('TBP/Prologue.mp3')).toBeNull()
    expect(readPartTitle('03 - Red Coast.mp3')).toBe('Red Coast')
    expect(readPartTitle('第12章 红岸之一.mp3')).toBe('第12章 红岸之一')
    expect(placeBookFile('TBP/02. Three Body.mp3', 'audiobook')).toMatchObject({ partNumber: 2, title: 'Three Body' })
  })

  it('orders parts by number, then by path', () => {
    const parts = [
      { partNumber: 10, objectKey: 'b/10.mp3' },
      { partNumber: null, objectKey: 'b/Part 2.mp3' },
      { partNumber: 2, objectKey: 'b/02.mp3' },
      { partNumber: null, objectKey: 'b/Part 10.mp3' },
    ]
    expect([...parts].sort(compareParts).map((part) => part.objectKey)).toEqual([
      'b/02.mp3',
      'b/10.mp3',
      'b/Part 2.mp3',
      'b/Part 10.mp3',
    ])
  })
})

describe('scanned books', () => {
  it('shelves ebooks by extension and audiobooks by m4b or audiobook folder', () => {
    expect(scannedBookFormat('Books/Dune.EPUB')).toBe('ebook')
    expect(scannedBookFormat('Books/Dune/01.mp3')).toBe('audiobook')
    expect(scannedBookFormat('Books/cover.jpg')).toBeNull()
    expect(isEbookFile('Airtrove/Books/Dune.EPUB')).toBe(true)
    expect(isEbookFile('Airtrove/Books/Dune.m4b')).toBe(false)
    expect(isAudiobookFile('Airtrove/Dune.m4b', 'Airtrove')).toBe(true)
    expect(isAudiobookFile('Airtrove/Audiobooks/Frank Herbert/Dune/01.mp3', 'Airtrove')).toBe(true)
    expect(isAudiobookFile('Airtrove/有声书/Dune/01.mp3', 'Airtrove')).toBe(true)
    expect(isAudiobookFile('Airtrove/Music/Radiohead/OK Computer/01.mp3', 'Airtrove')).toBe(false)
    expect(isAudiobookFile('Airtrove/Audiobooks/Frank Herbert/Dune/cover.jpg', 'Airtrove')).toBe(false)
  })
})
