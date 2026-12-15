import { describe, expect, it } from 'vitest'
import {
  bookAddress,
  bookAuthorIdFromKey,
  bookAuthorKey,
  bookKeyFromAddress,
  isBookMediaKey,
  isLegacyBookAuthorId,
  legacyBookKey,
  toIsbn13,
} from './book-address'

describe('book addresses', () => {
  it('name a book by its AirMeta id, with no provider prefix', () => {
    expect(bookKeyFromAddress('ol-OL27448W')).toBe('airmeta:book:ol-OL27448W')
    expect(bookKeyFromAddress('am-01a27b62-3357-7afc-a8f4-40381b5ded59')).toBe(
      'airmeta:book:am-01a27b62-3357-7afc-a8f4-40381b5ded59',
    )
    expect(bookAddress('airmeta:book:ol-OL27448W')).toBe('ol-OL27448W')
    expect(bookAddress('airmeta:book:am-01a27b62-3357-7afc-a8f4-40381b5ded59')).toBe(
      'am-01a27b62-3357-7afc-a8f4-40381b5ded59',
    )
  })

  it('read an address given out before AirMeta ids only as an input', () => {
    expect(bookKeyFromAddress('OL27448W')).toBeNull()
    expect(legacyBookKey('OL27448W')).toBe('openlibrary:work:OL27448W')
    expect(legacyBookKey('9787536692930')).toBe('isbn:book:9787536692930')
    expect(legacyBookKey('7536692935')).toBe('isbn:book:9787536692930')
    expect(legacyBookKey('douban-1234567')).toBe('doubanbook:book:1234567')
    expect(bookAddress('openlibrary:work:OL27448W')).toBeNull()
    expect(bookAddress('doubanbook:book:1234567')).toBeNull()
  })

  it('refuse anything else, old encoded addresses included', () => {
    for (const address of [
      'openlibrary:work:OL27448W',
      'openlibrary%3Awork%3AOL27448W',
      'OL27448M',
      '9787536692931',
      'douban-',
      'douban-abc',
      'tt0133093',
      '',
    ]) {
      expect(bookKeyFromAddress(address)).toBeNull()
      expect(legacyBookKey(address)).toBeNull()
    }
    expect(bookAddress('openlibrary:edition:OL1M')).toBeNull()
    expect(bookAddress('tmdb:movie:603')).toBeNull()
    expect(bookAddress('airmeta:album:ol-OL1W')).toBeNull()
  })

  it('normalise ISBN-10 to ISBN-13 and check both digits', () => {
    expect(toIsbn13('0-14-032872-6')).toBe('9780140328721')
    expect(toIsbn13('080442957X')).toBe('9780804429573')
    expect(toIsbn13('0140328721')).toBeNull()
    expect(toIsbn13('978-7-5366-9293-0')).toBe('9787536692930')
  })

  it('know which media keys are books a member can save, request and hold', () => {
    expect(isBookMediaKey('airmeta:book:ol-OL27448W')).toBe(true)
    expect(isBookMediaKey('airmeta:book:am-01a27b62-3357-7afc-a8f4-40381b5ded59')).toBe(true)
    expect(isBookMediaKey('openlibrary:work:OL27448W')).toBe(false)
    expect(isBookMediaKey('isbn:book:9787536692930')).toBe(false)
    expect(isBookMediaKey('doubanbook:book:1234567')).toBe(false)
    expect(isBookMediaKey('openlibrary:edition:OL1M')).toBe(false)
    expect(isBookMediaKey('airmeta:album:mb-x')).toBe(false)
  })

  it('name an author by their AirMeta id, and know an old author address', () => {
    expect(bookAuthorKey('ol-OL31353A')).toBe('airmeta:author:ol-OL31353A')
    expect(bookAuthorKey('OL31353A')).toBeNull()
    expect(bookAuthorIdFromKey('airmeta:author:ol-OL31353A')).toBe('ol-OL31353A')
    expect(bookAuthorIdFromKey('openlibrary:author:OL31353A')).toBeNull()
    expect(isLegacyBookAuthorId('OL31353A')).toBe(true)
    expect(isLegacyBookAuthorId('douban-4512435')).toBe(true)
    expect(isLegacyBookAuthorId('douban-abc')).toBe(false)
    expect(isLegacyBookAuthorId('ol-OL31353A')).toBe(false)
  })
})
