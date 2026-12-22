import { bookKeyFromAddress, legacyBookKey } from '@shared/book-address'
import { describe, expect, it } from 'vitest'
import { bookPath, readerPath } from './book-format'

describe('book links', () => {
  it('lead to the AirMeta address, never an encoded media key [spec: books/pages/one-address]', () => {
    expect(bookPath('airmeta:book:ol-OL27448W')).toBe('/books/ol-OL27448W')
    expect(bookPath('airmeta:book:am-01a27b62-3357-7c2e-9e51-4d8f3a2b1c0d', 'audiobook')).toBe(
      '/books/am-01a27b62-3357-7c2e-9e51-4d8f3a2b1c0d?f=audio',
    )
    expect(readerPath('airmeta:book:ol-OL27448W', 'f1')).toBe('/books/ol-OL27448W/read?file=f1')
    expect(bookPath('openlibrary:work:OL27448W')).toBe('/books')
    expect(bookPath('isbn:book:9787309188189')).toBe('/books')
  })

  it('read an address an older version gave out as the key AirMeta answers for [spec: books/pages/one-address]', () => {
    expect(bookKeyFromAddress('ol-OL27448W')).toBe('airmeta:book:ol-OL27448W')
    expect(bookKeyFromAddress('OL27448W')).toBeNull()
    expect(legacyBookKey('OL27448W')).toBe('openlibrary:work:OL27448W')
    expect(legacyBookKey('douban-1234567')).toBe('doubanbook:book:1234567')
    expect(legacyBookKey('9787309188189')).toBe('isbn:book:9787309188189')
    expect(legacyBookKey('ol-OL27448W')).toBeNull()
  })
})
