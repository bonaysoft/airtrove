import { chineseVariants } from './chinese-script'
import { uniqueStrings } from './indexer-search'

export interface KnownName {
  value: string
  locale?: string | null
  primary?: boolean | null
}

export interface NamedWork {
  title: string
  creator: string | null
  titleNames: readonly KnownName[]
  creatorNames: readonly KnownName[]
  order: 'creator-title' | 'title-creator'
}

const MAX_OTHER_QUERIES = 3

export function otherNameQueries(work: NamedWork): string[] {
  const own = queryOf(work, work.title, work.creator)
  if (!own || writtenInLatin(own)) return []
  const creator = work.creator && writtenInLatin(work.creator) ? work.creator : latinNames(work.creatorNames)[0]
  const title = writtenInLatin(work.title) ? work.title : latinNames(work.titleNames)[0]
  const queries = [
    title ? queryOf(work, title, creator) : '',
    creator && title !== work.title ? queryOf(work, work.title, creator) : '',
    ...chineseVariants(own),
  ]
  return uniqueStrings(queries)
    .filter((query) => query.toLowerCase() !== own.toLowerCase())
    .slice(0, MAX_OTHER_QUERIES)
}

export function writtenVariants(names: readonly (string | null | undefined)[]): string[] {
  const given = uniqueStrings([...names])
  return uniqueStrings([...given, ...given.flatMap(chineseVariants)])
}

export function latinNames(names: readonly KnownName[]): string[] {
  const rank = ({ locale, primary }: KnownName) => (primary ? (locale === 'en' ? 0 : 1) : locale ? 2 : 3)
  return uniqueStrings(
    names
      .filter(({ value }) => writtenInLatin(value))
      .sort((a, b) => rank(a) - rank(b))
      .map(({ value }) => value),
  )
}

const NOT_LATIN_OR_MISDECODED = /[^\p{Script=Latin}\p{Script=Common}\p{Script=Inherited}]|[\u0080-¿×÷]/u

export function writtenInLatin(value: string): boolean {
  return /\p{Script=Latin}/u.test(value) && !NOT_LATIN_OR_MISDECODED.test(value)
}

function queryOf(work: NamedWork, title: string, creator: string | null | undefined): string {
  const terms = work.order === 'creator-title' ? [creator, title] : [title, creator]
  return terms
    .map((term) => term?.trim())
    .filter(Boolean)
    .join(' ')
}
