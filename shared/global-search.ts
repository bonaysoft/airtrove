import { z } from 'zod'

export const SEARCH_GROUPS = ['media', 'people', 'music', 'artists', 'songs', 'books'] as const
const PICK_GROUPS = ['media', 'music', 'songs', 'books'] as const
export const SEARCH_SCOPES = ['all', 'pick', ...SEARCH_GROUPS] as const
export const SEARCH_PREVIEW_LIMIT = 4
export const SEARCH_PAGE_SIZE = 20
export const SEARCH_STREAM_TYPE = 'application/x-ndjson'

export type SearchGroup = (typeof SEARCH_GROUPS)[number]
export type SearchScope = (typeof SEARCH_SCOPES)[number]

export function searchGroupsFor(scope: SearchScope): readonly SearchGroup[] {
  if (scope === 'all') return SEARCH_GROUPS
  if (scope === 'pick') return PICK_GROUPS
  return [scope]
}

export const searchQuerySchema = z.strictObject({
  q: z.string().trim().min(1).max(200),
  scope: z
    .enum(SEARCH_SCOPES)
    .default('all')
    .describe(
      'The catalog to search. Music searches albums. Pick searches media, albums, songs and books without library availability.',
    ),
  language: z.string().trim().min(2).max(35).optional(),
})

const string = z.string()
const nullableString = string.nullable()
const strings = z.array(string)
const media = z.object({
  id: z.number().int().positive(),
  kind: z.enum(['movie', 'tv']),
  title: string,
  originalTitle: string,
  overview: string,
  posterUrl: nullableString,
  backdropUrl: nullableString,
  releaseYear: nullableString,
  rating: z.number().nullable(),
  genres: strings,
  held: z.boolean().optional(),
})
const people = z.object({
  id: z.number().int().positive(),
  name: string,
  knownForDepartment: nullableString,
  portraitUrl: nullableString,
  knownFor: strings,
})
const music = z.object({
  mediaKey: string,
  albumId: string,
  title: string,
  artist: nullableString,
  artists: z.array(z.object({ id: nullableString, name: string, joinPhrase: string })),
  firstReleaseDate: nullableString,
  releaseYear: nullableString,
  releaseDate: nullableString,
  country: nullableString,
  primaryType: nullableString,
  secondaryTypes: strings,
  disambiguation: nullableString,
  coverArt: z.object({
    frontUrl: nullableString,
    frontThumbnailUrl: nullableString,
    backUrl: nullableString,
    backThumbnailUrl: nullableString,
  }),
  scoreLabel: nullableString.optional(),
})
const artists = z.object({
  mediaKey: string,
  name: string,
  type: nullableString,
  country: nullableString,
  disambiguation: nullableString,
  photoUrl: nullableString,
})
const songs = z.object({
  mediaKey: string,
  title: string,
  artists: strings,
  durationMs: z.number().nullable(),
  disambiguation: nullableString,
  album: z.object({ mediaKey: string, title: string, releaseYear: nullableString }).nullable(),
  coverUrl: nullableString,
})
const books = z.object({
  mediaKey: string,
  title: string,
  authors: strings,
  languages: strings,
  firstPublishYear: z.number().nullable(),
  coverUrl: nullableString,
  isbnCandidates: strings,
  editionKeys: strings,
  aliases: strings,
  authorRefs: z.array(z.object({ name: string, id: nullableString })).optional(),
})
function groupLine<G extends SearchGroup, S extends z.ZodType>(group: G, item: S) {
  return z.object({
    group: z.literal(group),
    items: z.array(item),
    count: z.number().int().nonnegative().describe('Number of matches in this group’s first page.'),
    degraded: z.boolean().optional(),
  })
}

const searchSuccessSchema = z.discriminatedUnion('group', [
  groupLine('media', media),
  groupLine('people', people),
  groupLine('music', music),
  groupLine('artists', artists),
  groupLine('songs', songs),
  groupLine('books', books),
])

export const searchLineSchema = z.union([
  searchSuccessSchema,
  z.object({ group: z.enum(SEARCH_GROUPS), failed: z.literal(true) }),
])
export type SearchLine = z.infer<typeof searchLineSchema>
export type SearchSuccess = z.infer<typeof searchSuccessSchema>
