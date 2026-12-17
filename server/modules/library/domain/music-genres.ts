const labels = [
  'Ambient',
  'Americana',
  'Ballad',
  'Blues',
  'C-Pop',
  'Country',
  'Electronic',
  'Folk',
  'Hip Hop',
  'Pop',
  'Punk',
  'R&B',
  'Rock',
  'Singer-Songwriter',
  'Soul',
  'Other',
]
const roots = new Map(labels.map((label) => [label.toLowerCase(), label]))

export function musicGenreArtwork(name: string): string | undefined {
  return roots.get(name)?.toLowerCase().replaceAll(' ', '-').replace('&', 'n')
}

export function createGenreGroups(graph: ReadonlyMap<string, readonly string[]>) {
  const resolved = new Map<string, string[]>()

  function labelsFor(tag: string): string[] {
    const key = tag.trim().toLowerCase()
    if (!key) return []
    const known = resolved.get(key)
    if (known) return known
    const labels = new Set<string>()
    const pending = new Set([key])
    for (const name of pending) {
      const root = roots.get(name)
      if (root) labels.add(root)
      else for (const parent of graph.get(name) ?? []) pending.add(parent)
    }
    const groups = labels.size ? [...labels] : ['Other']
    resolved.set(key, groups)
    return groups
  }

  return {
    group(tags: readonly string[]): string[] {
      return [...new Set(tags.flatMap(labelsFor))]
    },
    matchingTags(tags: readonly string[], genre: string): string[] {
      const label = roots.get(genre.trim().toLowerCase())
      return label ? tags.filter((tag) => labelsFor(tag).includes(label)) : []
    },
  }
}
