import { normalizeTitle } from '@shared/media-names'

const COMPILATION_ARTISTS = new Set(['various artists', 'various', 'va', 'v a', '群星', '合辑'].map(normalizeTitle))

// [spec: music/get/songs/placeholder-artist]
const SPECIAL_PURPOSE_ARTISTS = new Set([
  '[anonymous]',
  '[data]',
  '[dialogue]',
  '[no artist]',
  '[traditional]',
  '[unknown]',
  '[disney]',
  '[theatre]',
  '[church chimes]',
  '[language instruction]',
  '[christmas music]',
  '[classical music]',
  '[soundtrack]',
  '[nature sounds]',
  '[news report]',
])

export function isPlaceholderArtist(name: string): boolean {
  return (
    COMPILATION_ARTISTS.has(normalizeTitle(name)) ||
    SPECIAL_PURPOSE_ARTISTS.has(name.normalize('NFKC').trim().toLowerCase().replace(/\s+/g, ' '))
  )
}

export function performingArtists(names: readonly (string | null | undefined)[]): string[] {
  return names.filter(
    (name): name is string => typeof name === 'string' && name.trim() !== '' && !isPlaceholderArtist(name),
  )
}

// [spec: music/get/songs/placeholder-artist]
export function performingCredits<Credit extends { name: string }>(credits: readonly Credit[]): Credit[] {
  return credits.filter(({ name }) => !isPlaceholderArtist(name))
}
