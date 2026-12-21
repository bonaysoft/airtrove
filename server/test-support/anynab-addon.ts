const SEARCHES: Record<string, string[]> = {
  movie: ['q', 'title', 'year'],
  tv: ['q', 'title', 'season', 'episode'],
  album: ['q', 'artist', 'album'],
  song: ['q', 'artist', 'track'],
  ebook: ['q', 'title', 'author'],
  audiobook: ['q', 'title', 'author'],
}

export interface FakeAddon {
  kinds?: string[]
  protocols?: string[]
  reach?: 'specialist' | 'aggregator' | 'public'
  id?: string
  releases?: (url: URL) => { items: unknown[]; nextCursor?: string } | unknown[]
  lookup?: (id: string) => unknown
}

export function anynabManifest(addon: FakeAddon = {}) {
  const kinds = addon.kinds ?? Object.keys(SEARCHES)
  return {
    id: addon.id ?? 'com.example.nabmux',
    name: 'NabMux',
    apiVersions: ['2026-12-20'],
    auth: 'bearer',
    config: [],
    protocols: addon.protocols ?? ['torrent', 'http', 'cloudshare'],
    searches: Object.fromEntries(kinds.map((kind) => [kind, SEARCHES[kind] ?? ['q']])),
    reach: addon.reach ?? 'aggregator',
    releaseLookup: true,
  }
}

export function answerAnynab(url: URL, addon: FakeAddon = {}): Response | null {
  if (url.pathname === '/anynab/manifest') return Response.json(anynabManifest(addon))
  if (url.pathname === '/anynab/releases') {
    const answer = addon.releases?.(url) ?? []
    const page = Array.isArray(answer) ? { items: answer } : answer
    const asked = url.searchParams.get('protocol')?.split(',')
    const items = page.items.filter(
      (item) => !asked || asked.includes(String((item as { protocol?: string }).protocol ?? 'torrent')),
    )
    return Response.json({
      items,
      ...(page.nextCursor ? { pagination: { nextCursor: page.nextCursor } } : {}),
    })
  }
  const id = /^\/anynab\/releases\/(.+)$/.exec(url.pathname)?.[1]
  if (id) {
    const release = addon.lookup?.(decodeURIComponent(id))
    return release ? Response.json(release) : new Response('{}', { status: 404 })
  }
  return null
}

export function shareRelease(
  id: string,
  title: string,
  share: { provider: string; url: string; passcode?: string },
  extra: Record<string, unknown> = {},
) {
  return { id, protocol: 'cloudshare', title, source: { name: 'Share Channel' }, share, ...extra }
}

export function torrentRelease(id: string, title: string, extra: Record<string, unknown> = {}) {
  return {
    id,
    protocol: 'torrent',
    title,
    source: { name: 'Tracker' },
    torrent: { magnetUri: `magnet:?xt=urn:btih:${hexOf(id)}`, infoHash: hexOf(id), seeders: 10, leechers: 1 },
    ...extra,
  }
}

export function fileRelease(id: string, title: string, url: string, extra: Record<string, unknown> = {}) {
  return { id, protocol: 'http', title, source: { name: 'Files' }, file: { url, fileName: title }, ...extra }
}

function hexOf(value: string): string {
  return [...value]
    .map((character) => character.charCodeAt(0).toString(16))
    .join('')
    .padEnd(40, '0')
    .slice(0, 40)
}

export function addonRelease(
  fields: Record<string, string>,
  release: { id: string; title: string; link?: string },
): Record<string, unknown> {
  const protocol = fields.protocol ?? 'torrent'
  const answer: Record<string, unknown> = {
    id: release.id,
    protocol,
    title: release.title,
    ...(fields.size ? { size: Number(fields.size) } : {}),
    ...(fields.tmdbid ? { subject: { tmdbId: Number(fields.tmdbid) } } : {}),
  }
  if (protocol === 'cloudshare') {
    return {
      ...answer,
      share: {
        provider: fields.provider,
        url: release.link,
        ...(fields.passcode ? { passcode: fields.passcode } : {}),
      },
    }
  }
  if (protocol === 'http') return { ...answer, file: { url: release.link, fileName: fields.filename ?? null } }
  return {
    ...answer,
    torrent: {
      magnetUri: fields.magneturl ?? null,
      torrentUrl: release.link ?? null,
      seeders: fields.seeders ? Number(fields.seeders) : null,
    },
  }
}

export function addonPage(items: unknown[], nextCursor?: string): string {
  return JSON.stringify({ items, ...(nextCursor ? { pagination: { nextCursor } } : {}) })
}
