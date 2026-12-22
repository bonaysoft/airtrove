export function releaseSeasons(title: string): number[] {
  const seasons = new Set<number>()
  const add = (from: number, to = from) => {
    if (!Number.isInteger(from) || !Number.isInteger(to) || from < 0 || to < from || to - from > 100) return
    for (let season = from; season <= to; season += 1) seasons.add(season)
  }
  const text = title.replace(/[._]/g, ' ')

  for (const match of text.matchAll(/(?<![a-z0-9])s(\d{1,2})(?:e\d{1,4})*(?:(?:-|\s*-\s*s)(\d{1,2})(?!\d|e\d))?/gi)) {
    add(Number(match[1]), match[2] ? Number(match[2]) : undefined)
  }
  for (const match of text.matchAll(/\bseasons?\s*(\d{1,2})(?:\s*(?:-|to|~)\s*(\d{1,2}))?\b/gi)) {
    add(Number(match[1]), match[2] ? Number(match[2]) : undefined)
  }
  for (const match of text.matchAll(/第\s*(\d{1,2})(?:\s*[-~至]\s*(\d{1,2}))?\s*季/g)) {
    add(Number(match[1]), match[2] ? Number(match[2]) : undefined)
  }

  return [...seasons].sort((left, right) => left - right)
}

export function releaseCoversSeason(title: string, season: number): boolean {
  return releaseSeasons(title).includes(season)
}

export function seasonSearchToken(season: number): string {
  return `S${String(season).padStart(2, '0')}`
}
