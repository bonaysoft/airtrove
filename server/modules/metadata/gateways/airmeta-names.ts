import type { CatalogName, MusicAlias } from '@shared/types/metadata'
import { z } from 'zod'
import type { components } from './airmeta-openapi'

export function readsAirMeta<Spec>() {
  return <S extends z.ZodType>(schema: S & (Spec extends z.input<S> ? unknown : never)): S => schema
}

export const catalogNames = z
  .array(
    z.object({
      value: z.string(),
      locale: z.string().nullish(),
      primary: z.boolean().nullish(),
      source: z.string().optional(),
    }),
  )
  .optional()

export const musicBrainzAliases = readsAirMeta<components['schemas']['MusicBrainzAlias'][]>()(
  z.array(
    z.object({
      name: z.string(),
      locale: z.string().nullable(),
      primary: z.boolean().nullable(),
      type: z.string().nullable(),
    }),
  ),
)

type Aliases = z.infer<typeof musicBrainzAliases>

export function musicAliases(aliases: Aliases): MusicAlias[] {
  return aliases.map(({ name, locale, primary, type }) => ({ name, locale, primary: primary ?? false, type }))
}

export function namesWithAliases(names: readonly CatalogName[], aliases: Aliases): CatalogName[] {
  const known = new Set(names.map(({ value }) => value))
  const added = aliases.filter(({ name }) => !known.has(name) && known.add(name))
  return [
    ...names,
    ...added.map(({ name, locale, primary }) => ({ value: name, locale, primary, source: 'musicbrainz' })),
  ]
}

export function answersAddress(body: unknown, id: string): boolean {
  const parsed = z
    .object({
      requestedId: z.string(),
      identity: z.object({ id: z.string(), aliases: z.array(z.string()) }).optional(),
    })
    .safeParse(body)
  if (!parsed.success) return false
  const { requestedId, identity } = parsed.data
  return requestedId === id || (requestedId === identity?.id && identity.aliases.includes(id))
}
