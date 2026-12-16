import { MUSIC_AVAILABILITY_REASONS, MUSIC_DOWNLOAD_STATUSES } from '@shared/types/shelf'
import { z } from 'zod'

export const platformId = z.enum(['netease', 'qqmusic', 'kuwo'])
const id = z.string().min(1)
const text = z.string().nullable()
export const profile = z.object({ externalAccountId: id, displayName: z.string(), avatarUrl: text })
export const sources = z.object({
  sources: z.array(z.object({ id, name: z.string(), connected: z.boolean(), profile: profile.nullable() })),
})

export const searchResults = z.object({
  items: z.array(
    z.object({
      source: platformId,
      id: z.string().regex(/^[a-zA-Z0-9_-]{1,100}$/),
      title: id,
      artists: z.array(z.string()),
      album: text.default(null),
      durationMs: z.number().positive().nullable().default(null),
    }),
  ),
})

export const playlists = z.array(
  z.object({
    externalId: id,
    title: z.string(),
    description: text,
    coverUrl: text,
    ownerName: text,
    trackCount: z.number().int(),
    remoteUpdatedAt: text,
  }),
)

export const release = z.object({
  externalId: id,
  title: z.string(),
  artists: z.array(z.string()),
  releaseDate: text,
  releaseType: z.enum(['album', 'single', 'ep', 'compilation', 'soundtrack', 'live', 'broadcast', 'other', 'unknown']),
  providerReleaseType: text,
  coverUrl: text,
})

export const tracks = z.array(
  z.object({
    provider: platformId,
    externalId: id,
    mediaKey: id,
    title: z.string(),
    artists: z.array(z.string()),
    release: release
      .extend({
        provider: platformId,
        discNumber: z.number().int().nullable(),
        trackNumber: z.number().int().nullable(),
        metadataUpdatedAt: text.optional(),
      })
      .nullable(),
    coverUrl: text,
    durationMs: z.number().nullable(),
    isrcs: z.array(z.string()),
    addedAt: text.optional(),
  }),
)

export const availability = z.object({
  status: z.enum(MUSIC_DOWNLOAD_STATUSES),
  reason: z.enum(MUSIC_AVAILABILITY_REASONS).nullable(),
  providerCode: text,
  providerDetails: z.record(z.string(), z.union([text, z.number(), z.boolean()])),
})

export const check = z.object({
  results: z.record(z.string(), availability),
  interrupted: z
    .object({
      reason: z.enum(['authentication_required', 'risk_control', 'rate_limited', 'provider_error']),
      providerCode: text,
    })
    .nullable(),
})

export const resource = z.strictObject({
  url: z.url(),
  headers: z.strictObject({}),
  quality: z.enum(['standard', 'exhigh', 'lossless', 'hires']),
  extension: z.enum(['mp3', 'flac', 'm4a', 'm4b', 'mp4', 'aac', 'ogg', 'oga', 'opus', 'wav']),
  contentType: z
    .string()
    .regex(/^audio\/[\w.+-]+$/)
    .nullable(),
  contentLength: z.number().int().positive().nullable(),
})
