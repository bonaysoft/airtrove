import { stripShareLinkPasscode } from '@server/modules/storage'
import { uniqueStrings } from '@shared/indexer-search'
import {
  ADDON_CONFIG_FIELD_TYPES,
  ADDON_CONFIG_PREFIX,
  ADDON_TRUSTED_OPTION,
  type AddonConfigField,
  type IndexerSearchItem,
  type IndexerServedKind,
  type ReleaseOrigin,
} from '@shared/types/acquisition'
import { z } from 'zod'
import { type IndexerCapabilities, type IndexerReach, servedKinds } from '../domain/indexer-capabilities'
import { type ConnectorConfig, IndexerSearchError, type IndexerSearchInput, type IndexerSearchPage } from '../ports'

export const ANYNAB_API_VERSION = '2026-12-20'
export const MAX_PAGES = 10
const PAGE_MAX_ITEMS = 500
const RELEASE_ID_MAX = 512
const SPOKEN_PROTOCOLS = ['torrent', 'http', 'cloudshare', 'usenet'] as const
const SEARCH_KINDS: Record<IndexerServedKind, IndexerServedKind> = {
  movie: 'movie',
  tv: 'tv',
  album: 'album',
  song: 'song',
  ebook: 'ebook',
  audiobook: 'audiobook',
}
const NAME_FIELDS: Record<IndexerServedKind, string> = {
  movie: 'title',
  tv: 'title',
  album: 'album',
  song: 'track',
  ebook: 'title',
  audiobook: 'title',
}
const CATEGORIES: Record<IndexerServedKind, number> = {
  movie: 2000,
  tv: 5000,
  album: 3000,
  song: 3000,
  ebook: 7000,
  audiobook: 3030,
}

const text = z.string().trim().min(1).max(500)
export const manifestSchema = z.object({
  id: text,
  name: text,
  version: z.string().max(100).nullish(),
  description: z.string().max(2000).nullish(),
  homepage: z.string().max(2000).nullish(),
  apiVersions: z.array(z.string()).max(50),
  auth: z.enum(['bearer', 'none']),
  config: z
    .array(
      z.object({
        key: z
          .string()
          .regex(/^[A-Za-z0-9_.-]{1,64}$/)
          .refine((key) => key !== ADDON_TRUSTED_OPTION),
        label: text,
        type: z.enum(ADDON_CONFIG_FIELD_TYPES),
        required: z.boolean().default(false),
        secret: z.boolean().default(false),
        options: z
          .array(z.union([z.string(), z.object({ value: z.string(), label: z.string() })]))
          .max(200)
          .default([]),
      }),
    )
    .max(50)
    .default([]),
  protocols: z.array(z.string()).max(20),
  searches: z.record(z.string(), z.array(z.string()).max(50)),
  reach: z.enum(['specialist', 'aggregator', 'public']).default('aggregator'),
  releaseLookup: z.boolean().default(false),
  shares: z
    .object({ providers: z.array(z.object({ id: z.string().max(50), name: text })).max(100) })
    .nullish()
    .catch(null),
})
export type AnynabManifest = z.infer<typeof manifestSchema>
export type AnynabManifestInput = z.input<typeof manifestSchema>

const url = z.string().url().max(8192)
const count = z.number().int().nonnegative().nullish()
export const releaseSchema = z.object({
  // [spec: indexing/anynab/long-release-ids]
  id: z.string().trim().min(1).max(RELEASE_ID_MAX),
  protocol: z.string(),
  title: z.string().trim().min(1).max(1000),
  kind: z.string().nullish(),
  size: z.number().nonnegative().nullish(),
  publishedAt: z.string().nullish(),
  source: z
    .object({ id: z.string().nullish(), name: z.string().max(200), url: z.string().max(2000).nullish() })
    .nullish(),
  infoUrl: url.nullish(),
  subject: z.record(z.string(), z.unknown()).nullish(),
  expiresAt: z.string().nullish(),
  torrent: z
    .object({
      magnetUri: z.string().startsWith('magnet:').max(8192).nullish(),
      torrentUrl: url.nullish(),
      infoHash: z.string().max(100).nullish(),
      seeders: count,
      leechers: count,
      files: count,
    })
    .nullish(),
  file: z.object({ url, fileName: z.string().max(1000).nullish(), durationMs: count }).nullish(),
  share: z
    .object({ provider: z.string().max(50), url, passcode: z.string().max(100).nullish(), files: count })
    .nullish(),
  nzb: z
    .object({
      url: url.nullish(),
      grabs: count,
      group: z.string().max(200).nullish(),
      poster: z.string().max(200).nullish(),
      files: count,
    })
    .nullish(),
})
export type AnynabRelease = z.infer<typeof releaseSchema>
export type AnynabReleaseInput = z.input<typeof releaseSchema>

const pageSchema = z.object({
  items: z.array(z.unknown()).max(PAGE_MAX_ITEMS),
  pagination: z.object({ nextCursor: z.string().max(4096).nullish() }).nullish(),
  failedSources: z.array(z.string().max(200)).max(100).nullish(),
})
export interface AnynabPage {
  items: AnynabReleaseInput[]
  pagination?: { nextCursor?: string | null } | null
  failedSources?: string[] | null
}

export type LinkReference = (release: AnynabRelease, link: string) => string

// [spec: indexing/anynab/searched-by-identity]
export function searchParams(manifest: AnynabManifest, input: IndexerSearchInput): URLSearchParams | null {
  const params = new URLSearchParams()
  const kind = input.intent ? SEARCH_KINDS[input.intent.kind as IndexerServedKind] : undefined
  const offered = spokenProtocols(manifest)
  const wanted = input.protocol
    ? offered.filter((protocol) => protocol === input.protocol)
    : offered.filter((protocol) => protocol !== 'cloudshare')
  if (!wanted.length) return null
  params.set('protocol', wanted.join(','))
  if (!kind) {
    params.set('q', input.query)
    return params
  }
  const honoured = manifest.searches[kind]
  if (!honoured) return null
  // [spec: indexing/anynab/searched-by-every-name]
  if (input.alternateName && honoured.includes(NAME_FIELDS[kind])) return null
  const fields = Object.entries(searchFields(input)).filter(
    ([name, value]) => value !== undefined && value !== '' && honoured.includes(name),
  )
  if (!fields.length) return null
  params.set('kind', kind)
  for (const [name, value] of fields) {
    for (const each of Array.isArray(value) ? value : [value]) params.append(name, String(each))
  }
  // [spec: requests/share-search-scope]
  const drives = sharedDrives(input)
  if (drives && honoured.includes('provider')) params.set('provider', drives.join(','))
  return params
}

function sharedDrives(input: IndexerSearchInput): string[] | null {
  return input.protocol === 'cloudshare' && input.providers?.length ? input.providers : null
}

function searchFields(input: IndexerSearchInput): Record<string, string | number | string[] | undefined> {
  const intent = input.intent
  const named = intent && 'title' in intent ? intent : undefined
  const names = (own: string | undefined) => (own ? uniqueStrings([own, ...(input.names ?? [])]) : undefined)
  const imdbId = input.imdbId ? (input.imdbId.startsWith('tt') ? input.imdbId : `tt${input.imdbId}`) : undefined
  return {
    q: input.query,
    imdbId,
    tmdbId: input.tmdbId,
    tvdbId: input.tvdbId,
    musicbrainzReleaseGroupId: input.musicbrainzReleaseGroupId,
    musicbrainzRecordingId: input.musicbrainzRecordingId,
    isbn: input.isbn,
    title: names(named?.kind === 'movie' || named?.kind === 'tv' ? named.title : input.title),
    year: input.year,
    season: named?.kind === 'tv' ? named.season : undefined,
    episode: named?.kind === 'tv' ? named.episode : undefined,
    artist: named?.kind === 'album' || named?.kind === 'song' ? named.artist : undefined,
    album: names(named?.kind === 'album' ? named.title : undefined),
    track: names(named?.kind === 'song' ? named.title : undefined),
    author: input.author,
  }
}

export function pageOf(
  manifest: AnynabManifest,
  body: unknown,
  input: IndexerSearchInput,
  params: URLSearchParams,
  reference: LinkReference,
): IndexerSearchPage {
  const page = pageSchema.safeParse(body)
  if (!page.success) throw new IndexerSearchError('The addon answered a search with an invalid page.')
  // [spec: requests/share-search-scope]
  const drives = params.has('provider') ? null : sharedDrives(input)
  const providers = drives ? new Set(drives) : null
  let invalid = 0
  const items = page.data.items.flatMap((raw) => {
    const release = releaseSchema.safeParse(raw)
    if (!release.success) {
      invalid += 1
      return []
    }
    const item = toSearchItem(manifest, release.data, reference)
    return item && (!providers || (item.provider && providers.has(item.provider))) ? [item] : []
  })
  const next = page.data.pagination?.nextCursor ?? undefined
  return {
    items: uniqueReleases(items),
    more: Boolean(next),
    ...(next ? { cursor: next } : {}),
    failedSources: page.data.failedSources ?? [],
    ...(invalid ? { invalidReleases: invalid } : {}),
  }
}

export async function searchAllPages(
  searchOnce: (cursor: string | undefined) => Promise<IndexerSearchPage>,
): Promise<IndexerSearchPage> {
  const items: IndexerSearchItem[] = []
  const failed = new Set<string>()
  let invalid = 0
  let cursor: string | undefined
  for (let batch = 0; batch < MAX_PAGES; batch++) {
    const page = await searchOnce(cursor)
    items.push(...page.items)
    invalid += page.invalidReleases ?? 0
    for (const source of page.failedSources ?? []) failed.add(source)
    if (!page.more || !page.cursor) break
    cursor = page.cursor
  }
  return { items, more: false, failedSources: [...failed], ...(invalid ? { invalidReleases: invalid } : {}) }
}

function toSearchItem(
  manifest: AnynabManifest,
  release: AnynabRelease,
  reference: LinkReference,
): IndexerSearchItem | null {
  const kind = release.kind && release.kind in SEARCH_KINDS ? (release.kind as IndexerServedKind) : null
  const subject = release.subject ?? {}
  const origin = originOf(release)
  const item: IndexerSearchItem = {
    id: release.id,
    downloadTarget: null,
    title: release.title,
    fileName: null,
    indexer: '',
    ...(origin ? { origin } : {}),
    size: release.size ?? null,
    seeders: null,
    leechers: null,
    files: null,
    protocol: release.protocol,
    publishDate: dateOf(release.publishedAt),
    downloadUrl: null,
    magnetUrl: null,
    infoUrl: release.infoUrl ?? null,
    infoHash: null,
    categories: [],
    categoryIds: kind ? [CATEGORIES[kind]] : [],
    indexerFlags: [],
    imdbId: numberOf(subject.imdbId),
    tmdbId: numberOf(subject.tmdbId),
    tvdbId: numberOf(subject.tvdbId),
    ...(typeof subject.track === 'string' ? { track: subject.track } : {}),
  }
  switch (release.protocol) {
    case 'torrent': {
      const torrent = release.torrent
      if (!torrent?.magnetUri && !torrent?.torrentUrl) return null
      return {
        ...item,
        magnetUrl: torrent.magnetUri ?? null,
        downloadUrl: torrent.torrentUrl ? reference(release, torrent.torrentUrl) : null,
        infoHash: torrent.infoHash ?? null,
        seeders: torrent.seeders ?? null,
        leechers: torrent.leechers ?? null,
        files: torrent.files ?? null,
      }
    }
    case 'http': {
      const file = release.file
      if (!file) return null
      return {
        ...item,
        downloadUrl: reference(release, file.url),
        fileName: file.fileName ?? null,
        files: 1,
        ...(file.durationMs ? { durationMs: file.durationMs } : {}),
      }
    }
    case 'cloudshare': {
      const share = release.share
      if (!share) return null
      const providerName = manifest.shares?.providers.find((provider) => provider.id === share.provider)?.name
      const { url: downloadUrl, passcode: embedded } = stripShareLinkPasscode(share.url)
      const passcode = share.passcode?.trim() || embedded
      return {
        ...item,
        downloadUrl,
        provider: share.provider,
        ...(providerName ? { providerName } : {}),
        ...(passcode ? { passcode } : {}),
        files: share.files ?? null,
      }
    }
    // [spec: indexing/indexers/usenet-releases-read]
    case 'usenet': {
      const nzb = release.nzb
      return {
        ...item,
        files: nzb?.files ?? null,
        ...(typeof nzb?.grabs === 'number' ? { grabs: nzb.grabs } : {}),
        ...(nzb?.group ? { group: nzb.group } : {}),
        ...(nzb?.poster ? { poster: nzb.poster } : {}),
      }
    }
    default:
      return null
  }
}

export function capabilitiesOf(manifest: AnynabManifest): IndexerCapabilities {
  const kinds = servedKinds(Object.keys(manifest.searches))
  const protocols = spokenProtocols(manifest)
  return {
    kinds,
    reach: manifest.reach as IndexerReach,
    routed: true,
    protocols,
    direct: protocols.includes('http') && kinds.includes('song'),
  }
}

function spokenProtocols(manifest: AnynabManifest): string[] {
  return SPOKEN_PROTOCOLS.filter((protocol) => manifest.protocols.includes(protocol))
}

export function configFields(manifest: AnynabManifest): AddonConfigField[] {
  return manifest.config.map((field) => ({
    key: field.key,
    label: field.label,
    type: field.type,
    required: field.required,
    secret: field.secret,
    options: field.options.map((option) => (typeof option === 'string' ? { value: option, label: option } : option)),
  }))
}

export function configValues(
  config: ConnectorConfig,
  manifest?: AnynabManifest,
): Record<string, string | number | boolean> {
  const values: Record<string, string | number | boolean> = {}
  const stored = { ...config.options, ...config.credentials }
  const fields = manifest ? configFields(manifest) : null
  for (const [name, value] of Object.entries(stored)) {
    if (!name.startsWith(ADDON_CONFIG_PREFIX) || value === '') continue
    const key = name.slice(ADDON_CONFIG_PREFIX.length)
    const field = fields?.find((entry) => entry.key === key)
    if (fields && !field) continue
    values[key] = field?.type === 'number' ? Number(value) : field?.type === 'boolean' ? value === 'true' : value
  }
  return values
}

// [spec: indexing/anynab/searched-manually]
function originOf(release: AnynabRelease): ReleaseOrigin | null {
  const name = release.source?.name.trim()
  if (!name) return null
  return { name, url: webPage(release.source?.url) }
}

function webPage(value: string | null | undefined): string | null {
  if (!value) return null
  try {
    const url = new URL(value)
    return url.protocol === 'https:' || url.protocol === 'http:' ? url.toString() : null
  } catch {
    return null
  }
}

function uniqueReleases(items: IndexerSearchItem[]): IndexerSearchItem[] {
  const seen = new Set<string>()
  return items.filter((item) => !seen.has(item.id) && Boolean(seen.add(item.id)))
}

function numberOf(value: unknown): number | null {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null
  if (typeof value !== 'string' || !value) return null
  const parsed = Number(value.replace(/^tt/i, ''))
  return Number.isFinite(parsed) ? parsed : null
}

function dateOf(value: string | null | undefined): string | null {
  if (!value) return null
  const time = Date.parse(value)
  return Number.isNaN(time) ? null : new Date(time).toISOString()
}
