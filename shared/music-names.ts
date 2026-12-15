import { normalizeMatchName } from '@tftt/airfin-core'

export { matchTrackName } from '@tftt/airfin-core'

const BRACKETED = /\s*[([（【][^)\]）】]*[)\]）】]/gu

export function musicNameKey(name: string): string {
  return normalizeMatchName(name.normalize('NFKC').replace(BRACKETED, '').replaceAll('&', 'and'))
}

export function trackNameKey(name: string): string {
  return normalizeMatchName(name.normalize('NFKC'))
}

export function sameMusicName(a: string | null | undefined, b: string | null | undefined): boolean {
  if (!a || !b) return false
  const key = musicNameKey(a)
  return key !== '' && key === musicNameKey(b)
}

export function musicSearchTitle(title: string): string {
  return title.replace(BRACKETED, '').trim() || title
}
