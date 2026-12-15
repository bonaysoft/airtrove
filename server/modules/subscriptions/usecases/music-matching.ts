import { MetadataBusyError } from '@server/kernel/errors'
import { askOnce, MUSIC_CATALOG_SOURCES, type MusicCatalogSource } from '@server/modules/metadata'
import { airMetaKey } from '@shared/media-key'
import type { Deps } from './deps'

const MATCH_BATCH = 50
const MATCH_CHUNK = 10
const RECHECK_AFTER_MS = 7 * 24 * 60 * 60 * 1000

type Identified = { song: string; album: string } | null
type MusicIds = NonNullable<Deps['musicIds']>
type MusicIdQuery = Parameters<MusicIds['match']>[0][number]
type MusicIdAnswer = Awaited<ReturnType<MusicIds['match']>>[number]

export async function matchMusicTracks(
  deps: Deps,
  now = new Date(),
  limit = MATCH_BATCH,
): Promise<{ matched: number; notFound: number }> {
  const tracks = await deps.listedSongsRepo.listToMatch(now.getTime() - RECHECK_AFTER_MS, limit)
  if (tracks.length === 0) return { matched: 0, notFound: 0 }
  const queries = tracks.flatMap((track) =>
    isCatalog(track.provider)
      ? [
          {
            source: track.provider,
            type: 'track' as const,
            id: track.externalId,
            title: track.title,
            ...(track.artists[0] ? { artist: track.artists[0] } : {}),
          },
        ]
      : [],
  )
  const byId = deps.musicIds ? await matchCatalog(deps.musicIds, queries) : []
  const answers = new Map<string, Identified | undefined>()
  let position = 0
  for (const track of tracks) {
    if (!isCatalog(track.provider)) continue
    const answer = byId[position++]
    answers.set(
      track.id,
      answer === undefined
        ? undefined
        : answer?.airmeta?.song && answer.airmeta.album
          ? (answer.airmeta as Identified)
          : null,
    )
  }
  const matchedKeys: string[] = []
  let matched = 0
  let notFound = 0
  for (const track of tracks) {
    let found: Identified | undefined
    if (isCatalog(track.provider)) found = answers.get(track.id)
    else {
      const result = await askOnce(async () => ({
        match: await deps.musicProvider.match({
          title: track.title,
          artist: track.artists[0] ?? null,
          album: track.album?.title ?? null,
          durationMs: track.durationMs,
        }),
      }))
      if (!result) break
      found = result.match
    }
    if (found === undefined) continue
    await deps.songsRepo.setMatch(
      track.id,
      {
        songKey: found ? airMetaKey('song', found.song) : null,
        albumKey: found ? airMetaKey('album', found.album) : null,
        checkedAt: now.getTime(),
      },
      now.getTime(),
    )
    if (found) {
      matched += 1
      matchedKeys.push(track.mediaKey)
    } else notFound += 1
  }
  await deps.downloadUploadsRepo?.resumeFiling(matchedKeys)
  return { matched, notFound }
}

async function matchCatalog(musicIds: MusicIds, queries: MusicIdQuery[]): Promise<MusicIdAnswer[]> {
  const chunks = queries.length === 0 ? [[]] : chunked(queries, MATCH_CHUNK)
  const answers: MusicIdAnswer[] = []
  for (const chunk of chunks) {
    try {
      answers.push(...(await musicIds.match(chunk)))
    } catch (error: unknown) {
      if (error instanceof MetadataBusyError) throw error
      answers.push(...chunk.map(() => undefined))
    }
  }
  return answers
}

function chunked<T>(items: readonly T[], size: number): T[][] {
  const chunks: T[][] = []
  for (let start = 0; start < items.length; start += size) chunks.push(items.slice(start, start + size))
  return chunks
}

function isCatalog(provider: string): provider is MusicCatalogSource {
  return (MUSIC_CATALOG_SOURCES as readonly string[]).includes(provider)
}
