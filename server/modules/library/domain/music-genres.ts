const musicBrainzParents: Record<string, string[]> = {
  'acoustic rock': ['rock'],
  'alternative pop': ['pop'],
  'alternative rock': ['rock'],
  'art pop': ['pop'],
  'art rock': ['rock'],
  'blue-eyed soul': ['r&b'],
  brostep: ['dubstep'],
  cantopop: ['c-pop'],
  'chamber pop': ['indie pop'],
  chillwave: ['indietronica'],
  'contemporary country': ['country'],
  'contemporary folk': ['folk'],
  'contemporary r&b': ['r&b'],
  'country pop': ['country', 'pop'],
  'country rock': ['country', 'rock'],
  'dance-pop': ['pop'],
  'deep house': ['house'],
  downtempo: ['electronic'],
  dubstep: ['edm'],
  edm: ['electronic'],
  electroclash: ['edm'],
  electropop: ['pop'],
  'folk pop': ['contemporary folk', 'pop'],
  'french house': ['house'],
  'future bass': ['edm'],
  house: ['edm'],
  'indie folk': ['contemporary folk'],
  'indie pop': ['pop'],
  indietronica: ['electronic'],
  mandopop: ['c-pop'],
  'neo soul': ['soul'],
  'pop punk': ['punk rock'],
  'pop rap': ['hip hop'],
  'pop rock': ['pop', 'rock'],
  'pop soul': ['pop', 'soul'],
  'post-grunge': ['alternative rock'],
  'punk rock': ['punk'],
  'soft rock': ['rock'],
  'synth-pop': ['pop'],
  'zhongguo feng': ['c-pop'],
}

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
]
const byName = new Map(labels.map((label) => [label.toLowerCase(), [label]]))

function resolve(name: string): string[] {
  const known = byName.get(name)
  if (known) return known
  const groups = [...new Set(musicBrainzParents[name].flatMap(resolve))]
  byName.set(name, groups)
  return groups
}
for (const name of Object.keys(musicBrainzParents)) resolve(name)

export function musicGenres(tags: readonly string[]): string[] {
  const groups = new Map<string, string>()
  for (const tag of tags) {
    const name = tag.trim()
    if (!name) continue
    for (const label of byName.get(name.toLowerCase()) ?? [name]) {
      const key = label.toLowerCase()
      if (!groups.has(key)) groups.set(key, label)
    }
  }
  return [...groups.values()]
}

export function musicGenreTags(genre: string): string[] {
  const key = genre.trim().toLowerCase()
  const tags = new Set([key])
  for (const [tag, groups] of byName) {
    if (groups.some((label) => label.toLowerCase() === key)) tags.add(tag)
  }
  return [...tags]
}

export function musicGenreArtwork(name: string): string | undefined {
  const label = labels.find((label) => label.toLowerCase() === name)
  return label?.toLowerCase().replaceAll(' ', '-').replace('&', 'n')
}
