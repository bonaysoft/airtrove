import { airMetaIdOf, airMetaKey, isAirMetaId } from './media-key'

const OPEN_LIBRARY_WORK = /^OL[0-9]+W$/
const OPEN_LIBRARY_AUTHOR = /^OL[0-9]+A$/
const DOUBAN_ID = /^[1-9][0-9]{0,15}$/

export function toIsbn13(value: string): string | null {
  const isbn = value.replace(/[\s-]+/g, '').toUpperCase()
  if (/^97[89][0-9]{10}$/.test(isbn)) return isbn13CheckDigit(isbn.slice(0, 12)) === isbn[12] ? isbn : null
  if (!/^[0-9]{9}[0-9X]$/.test(isbn)) return null
  const sum = [...isbn].reduce((total, digit, index) => total + (digit === 'X' ? 10 : Number(digit)) * (10 - index), 0)
  if (sum % 11 !== 0) return null
  const body = `978${isbn.slice(0, 9)}`
  return `${body}${isbn13CheckDigit(body)}`
}

function isbn13CheckDigit(body: string): string {
  const sum = [...body].reduce((total, digit, index) => total + Number(digit) * (index % 2 === 0 ? 1 : 3), 0)
  return String((10 - (sum % 10)) % 10)
}

export function bookKeyFromAddress(address: string): string | null {
  return isAirMetaId(address) ? airMetaKey('book', address) : null
}

export function bookAddress(mediaKey: string): string | null {
  return airMetaIdOf(mediaKey, 'book')
}

export function isBookMediaKey(mediaKey: string): boolean {
  return bookAddress(mediaKey) !== null
}

export function legacyBookKey(address: string): string | null {
  if (OPEN_LIBRARY_WORK.test(address)) return `openlibrary:work:${address}`
  const douban = address.match(/^douban-(.+)$/)?.[1]
  if (douban !== undefined) return DOUBAN_ID.test(douban) ? `doubanbook:book:${douban}` : null
  const isbn = toIsbn13(address)
  return isbn ? `isbn:book:${isbn}` : null
}

export function bookAuthorKey(id: string): string | null {
  return isAirMetaId(id) ? airMetaKey('author', id) : null
}

export function bookAuthorIdFromKey(mediaKey: string): string | null {
  return airMetaIdOf(mediaKey, 'author')
}

export function isLegacyBookAuthorId(address: string): boolean {
  if (OPEN_LIBRARY_AUTHOR.test(address)) return true
  const douban = address.match(/^douban-(.+)$/)?.[1]
  return douban !== undefined && DOUBAN_ID.test(douban)
}
