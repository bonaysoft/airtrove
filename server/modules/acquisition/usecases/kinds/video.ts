import type { LibraryKind } from '@server/modules/library'
import { resolveSourceTarget } from '@server/modules/metadata'
import { uniqueStrings } from '@shared/indexer-search'
import { parseTmdbMediaKey } from '@shared/media-key'
import { type VideoSearchPlan, type VideoWanted, videoSearchPlan } from '../video-release-search'
import type { AcquisitionKind, AcquisitionKindDeps, TitleCardRead } from './kind'
import { episodesWork, filmWork } from './video-archive'

export interface VideoAcquisitionKind extends AcquisitionKind {
  releasePlan(
    deps: AcquisitionKindDeps,
    title: { kind: 'movie' | 'tv'; tmdbId: number; imdbId?: string | null },
    wanted?: VideoWanted,
  ): Promise<VideoSearchPlan>
}

export function createVideoAcquisitionKind(library: LibraryKind, titleCard: TitleCardRead): VideoAcquisitionKind {
  return {
    id: 'video',

    async archiveSubject(deps, subject) {
      if (!library.owns({ mediaKey: subject.resourceKey, category: subject.spec.category ?? null })) return null
      const media = parseTmdbMediaKey(subject.resourceKey)
      if (!media) return null
      const releaseTitle = subject.spec.title ?? null
      const named = await resolveSourceTarget(deps, 'tmdb')
        .then((source) => deps.mediaProvider.details(source, media.kind, media.tmdbId, 'US'))
        .then(
          (details) => ({
            title: details.englishTitle || details.title,
            year: Number(details.releaseYear) || null,
            titles: uniqueStrings([details.title, details.originalTitle, details.englishTitle, ...details.aliases]),
            runtimeMinutes: subject.spec.acceptsShortFilm ? null : details.runtimeMinutes,
          }),
          () => ({ title: releaseTitle || subject.id, year: null, titles: [] }),
        )
      return media.kind === 'movie'
        ? filmWork({ tmdbId: media.tmdbId, releaseTitle, ...named })
        : episodesWork(
            { tmdbId: media.tmdbId, releaseTitle, title: named.title, year: named.year },
            subject.spec.episodes,
          )
    },

    async searchPlan(deps, work, wanted) {
      const tmdb = parseTmdbMediaKey(work.mediaKey)
      if (!tmdb) throw new Error('Not a film or series key.')
      const plan = await this.releasePlan(
        deps,
        { kind: tmdb.kind, tmdbId: tmdb.tmdbId },
        tmdb.kind === 'tv'
          ? {
              seasonNumber: work.seasonNumber ?? 1,
              episodeNumber: wanted.episode?.number ?? null,
              episodeCount: wanted.episode?.episodeCount ?? null,
            }
          : {},
      )
      const { summary } = plan
      return {
        display: { title: summary.title, year: summary.releaseYear, imageUrl: summary.posterUrl },
        target: plan.target,
        inputs: plan.inputs,
        unreleased: Boolean(summary.releaseYear && Number(summary.releaseYear) > new Date().getUTCFullYear()),
      }
    },

    releasePlan(deps, title, wanted) {
      return videoSearchPlan(deps, titleCard, title, wanted)
    },
  }
}
