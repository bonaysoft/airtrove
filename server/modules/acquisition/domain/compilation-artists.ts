import { normalizeTitle } from '@shared/media-names'

const COMPILATION_ARTISTS = new Set(['various artists', 'various', 'va', 'v a', '群星', '合辑'].map(normalizeTitle))

export function isCompilationArtist(name: string): boolean {
  return COMPILATION_ARTISTS.has(normalizeTitle(name))
}

export function performingArtists(names: readonly string[]): string[] {
  return names.filter((name) => !isCompilationArtist(name))
}
