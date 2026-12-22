import { z } from 'zod'

export const EXTRAS_CONTEXT_MAX_LENGTH = 4000

const TITLE_MAX = 256
const GENRE_MAX = 64
const GENRES_MAX = 10
const LANGUAGE_MAX = 35
const ID_MAX = 32
const LOGO_MAX = 512

export const extrasContextSchema = z
  .object({
    title: z.string().max(TITLE_MAX),
    originalTitle: z.string().max(TITLE_MAX),
    language: z.string().max(LANGUAGE_MAX).nullable(),
    originalLanguageCode: z
      .string()
      .regex(/^[a-z]{2,3}$/)
      .nullable(),
    genres: z.array(z.string().max(GENRE_MAX)).max(GENRES_MAX),
    imdb: z
      .string()
      .regex(/^tt\d+$/)
      .nullable(),
    tvdb: z.string().regex(/^\d+$/).nullable(),
    collectionId: z.number().int().positive().nullable(),
    directorId: z.number().int().positive().nullable(),
    logoUrl: z.string().max(LOGO_MAX).nullable(),
    hasPreferredLogo: z.boolean(),
    releaseYear: z
      .string()
      .regex(/^\d{4}$/)
      .nullable()
      .optional()
      .catch(null),
  })
  .strict()

export type ExtrasContext = z.infer<typeof extrasContextSchema>

export function parseExtrasContext(value: string): ExtrasContext | null {
  if (value.length > EXTRAS_CONTEXT_MAX_LENGTH) return null
  let parsed: unknown
  try {
    parsed = JSON.parse(value)
  } catch {
    return null
  }
  const result = extrasContextSchema.safeParse(parsed)
  return result.success ? result.data : null
}

export interface ExtrasContextInput {
  title: string
  originalTitle: string
  language: string | null
  originalLanguageCode: string | null
  genres: readonly string[]
  imdb: string | null
  tvdb: string | null
  collectionId: number | null
  directorId: number | null
  logoUrl: string | null
  hasPreferredLogo: boolean
  releaseYear?: string | null
}

export function extrasContextJson(input: ExtrasContextInput): string {
  const context: ExtrasContext = {
    title: bounded(input.title, TITLE_MAX),
    originalTitle: bounded(input.originalTitle, TITLE_MAX),
    language: boundedNullable(input.language, LANGUAGE_MAX),
    originalLanguageCode:
      typeof input.originalLanguageCode === 'string' && /^[a-z]{2,3}$/.test(input.originalLanguageCode)
        ? input.originalLanguageCode
        : null,
    genres: input.genres
      .filter((genre): genre is string => typeof genre === 'string')
      .slice(0, GENRES_MAX)
      .map((genre) => bounded(genre, GENRE_MAX)),
    imdb: validId(input.imdb, /^tt\d+$/) ? input.imdb : null,
    tvdb: validId(input.tvdb, /^\d+$/) ? input.tvdb : null,
    collectionId: positiveInteger(input.collectionId),
    directorId: positiveInteger(input.directorId),
    logoUrl: boundedNullable(input.logoUrl, LOGO_MAX),
    hasPreferredLogo: input.hasPreferredLogo === true,
    releaseYear: validYear(input.releaseYear),
  }
  return JSON.stringify(context)
}

function bounded(value: string, max: number): string {
  return typeof value === 'string' ? value.slice(0, max) : ''
}

function boundedNullable(value: string | null, max: number): string | null {
  return typeof value === 'string' && value.length > 0 ? value.slice(0, max) : null
}

function validId(value: string | null, pattern: RegExp): value is string {
  return typeof value === 'string' && value.length <= ID_MAX && pattern.test(value)
}

function validYear(value: string | null | undefined): string | null {
  return typeof value === 'string' && /^\d{4}$/.test(value) ? value : null
}

function positiveInteger(value: number | null): number | null {
  return typeof value === 'number' && Number.isInteger(value) && value > 0 ? value : null
}
