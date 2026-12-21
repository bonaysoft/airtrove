import { z } from 'zod'
import { bookReleaseTags, namesWantedPerformance, releaseSourceLabel } from './indexer-search'
import { analyzeIndexerRelease, type ReleaseSourceTier } from './release-analysis'
import { releaseCoversSeason } from './release-season'
import type { IndexerSearchItem, ReleaseFull } from './types/acquisition'
import type { RejectionReason } from './types/requests'
import { isOtherVideoEdition, matchText, namesVideoWork } from './video-release-names'

export const VIDEO_TIERS = ['2160p-hdr', '2160p', '1080p', '720p'] as const
export type VideoTier = (typeof VIDEO_TIERS)[number]

export const RETRY_INTERVALS = ['6h', '1d', '3d', '1w'] as const
export type RetryInterval = (typeof RETRY_INTERVALS)[number]

export const SUBTITLE_PREFERENCES = ['prefer-chinese', 'require-chinese', 'any'] as const
export type SubtitlePreference = (typeof SUBTITLE_PREFERENCES)[number]

export const AUDIO_PREFERENCES = ['original', 'any'] as const
export type AudioPreference = (typeof AUDIO_PREFERENCES)[number]

export const MUSIC_FORMATS = ['flac', 'mp3-320', 'mp3'] as const
export type MusicFormat = (typeof MUSIC_FORMATS)[number]

export const EBOOK_FORMATS = ['epub', 'pdf', 'mobi', 'azw3'] as const
export type EbookFormat = (typeof EBOOK_FORMATS)[number]

export const AUDIOBOOK_FORMATS = ['m4b', 'mp3'] as const
export type AudiobookFormat = (typeof AUDIOBOOK_FORMATS)[number]

export interface UpgradeCeilings {
  video: VideoTier
  music: MusicFormat
  ebook: EbookFormat
  audiobook: AudiobookFormat
}

export interface AutomationRules {
  retryEvery: RetryInterval
  upgrade: boolean
  upgradeCeiling: UpgradeCeilings
}

export interface VideoRules {
  tiers: [VideoTier, ...Array<VideoTier | null>]
  preferBrowserPlayable: boolean
  minSeeders: number
  maxSizeGb: number | null
  audio: AudioPreference
  subtitles: SubtitlePreference
  excludedWords: string[]
}

export interface MusicRules {
  formats: [MusicFormat, ...Array<MusicFormat | null>]
  minSeeders: number
}

export interface BookRules {
  ebookFormats: [EbookFormat, ...Array<EbookFormat | null>]
  audiobookFormat: AudiobookFormat
}

export interface FulfilmentRules {
  automation: AutomationRules
  video: VideoRules
  music: MusicRules
  book: BookRules
}

const tiers = <T extends readonly [string, ...string[]]>(values: T) =>
  z
    .tuple([z.enum(values)], z.enum(values).nullable())
    .refine((list) => list.length <= values.length, 'Too many entries.')
    .refine((list) => {
      const present = list.filter(Boolean)
      return new Set(present).size === present.length
    }, 'Each entry may appear once.')

export const fulfilmentRulesSchema = z
  .object({
    automation: z
      .object({
        retryEvery: z.enum(RETRY_INTERVALS),
        upgrade: z.boolean(),
        upgradeCeiling: z
          .object({
            video: z.enum(VIDEO_TIERS),
            music: z.enum(MUSIC_FORMATS),
            ebook: z.enum(EBOOK_FORMATS),
            audiobook: z.enum(AUDIOBOOK_FORMATS),
          })
          .strict(),
      })
      .strict(),
    video: z
      .object({
        tiers: tiers(VIDEO_TIERS),
        preferBrowserPlayable: z.boolean(),
        minSeeders: z.number().int().min(0).max(1000),
        maxSizeGb: z.number().positive().max(1000).nullable(),
        audio: z.enum(AUDIO_PREFERENCES),
        subtitles: z.enum(SUBTITLE_PREFERENCES),
        excludedWords: z.array(z.string().trim().min(1).max(40)).max(30),
      })
      .strict(),
    music: z.object({ formats: tiers(MUSIC_FORMATS), minSeeders: z.number().int().min(0).max(1000) }).strict(),
    book: z.object({ ebookFormats: tiers(EBOOK_FORMATS), audiobookFormat: z.enum(AUDIOBOOK_FORMATS) }).strict(),
  })
  .strict()

export const storedFulfilmentRulesSchema = z
  .object({
    automation: z
      .object({
        retryEvery: z.enum(RETRY_INTERVALS),
        upgrade: z.boolean(),
        upgradeCeiling: z
          .object({
            video: z.enum(VIDEO_TIERS),
            music: z.enum(MUSIC_FORMATS),
            ebook: z.enum(EBOOK_FORMATS),
            audiobook: z.enum(AUDIOBOOK_FORMATS),
          })
          .strict()
          .optional(),
      })
      .strict()
      .optional(),
    video: z
      .object({
        tiers: tiers(VIDEO_TIERS),
        preferBrowserPlayable: z.boolean(),
        minSeeders: z.number().int().min(0).max(1000),
        maxSizeGb: z.number().positive().max(1000).nullable(),
        audio: z.enum(AUDIO_PREFERENCES),
        subtitles: z.enum(SUBTITLE_PREFERENCES),
        excludedWords: z.array(z.string().trim().min(1).max(40)).max(30),
        upgradeCeiling: z.enum(VIDEO_TIERS).optional(),
        upgrade: z.boolean().optional(),
        retryEvery: z.enum(RETRY_INTERVALS).optional(),
      })
      .strict(),
    music: z.object({ formats: tiers(MUSIC_FORMATS), minSeeders: z.number().int().min(0).max(1000) }).strict(),
    book: z.object({ ebookFormats: tiers(EBOOK_FORMATS), audiobookFormat: z.enum(AUDIOBOOK_FORMATS) }).strict(),
  })
  .strict()
  .transform(
    ({ automation, video, music, book }): FulfilmentRules => ({
      automation: {
        retryEvery: automation?.retryEvery ?? video.retryEvery ?? DEFAULT_FULFILMENT_RULES.automation.retryEvery,
        upgrade: automation?.upgrade ?? video.upgrade ?? DEFAULT_FULFILMENT_RULES.automation.upgrade,
        upgradeCeiling: {
          video:
            automation?.upgradeCeiling?.video ??
            video.upgradeCeiling ??
            DEFAULT_FULFILMENT_RULES.automation.upgradeCeiling.video,
          music: automation?.upgradeCeiling?.music ?? DEFAULT_FULFILMENT_RULES.automation.upgradeCeiling.music,
          ebook: automation?.upgradeCeiling?.ebook ?? DEFAULT_FULFILMENT_RULES.automation.upgradeCeiling.ebook,
          audiobook:
            automation?.upgradeCeiling?.audiobook ?? DEFAULT_FULFILMENT_RULES.automation.upgradeCeiling.audiobook,
        },
      },
      video: {
        tiers: video.tiers,
        preferBrowserPlayable: video.preferBrowserPlayable,
        minSeeders: video.minSeeders,
        maxSizeGb: video.maxSizeGb,
        audio: video.audio,
        subtitles: video.subtitles,
        excludedWords: video.excludedWords,
      },
      music,
      book,
    }),
  )

export const DEFAULT_FULFILMENT_RULES: FulfilmentRules = {
  automation: {
    retryEvery: '1d',
    upgrade: false,
    upgradeCeiling: { video: '2160p-hdr', music: 'flac', ebook: 'epub', audiobook: 'm4b' },
  },
  video: {
    tiers: ['2160p-hdr', '1080p', '720p'],
    preferBrowserPlayable: true,
    minSeeders: 5,
    maxSizeGb: 8,
    audio: 'original',
    subtitles: 'prefer-chinese',
    excludedWords: ['CAM', 'TS'],
  },
  music: { formats: ['flac', 'mp3-320'], minSeeders: 3 },
  book: { ebookFormats: ['epub', 'pdf'], audiobookFormat: 'm4b' },
}

export const RETRY_INTERVAL_MS: Record<RetryInterval, number> = {
  '6h': 6 * 3_600_000,
  '1d': 24 * 3_600_000,
  '3d': 72 * 3_600_000,
  '1w': 168 * 3_600_000,
}

export interface FulfilmentTarget {
  kind: 'movie' | 'tv' | 'music' | 'book'
  seasonNumber?: number | null
  episodeNumber?: number | null
  episodeCount?: number | null
  bookFormat?: 'ebook' | 'audiobook' | null
  /** [spec: music/get/albums/album-not-taken-from-one-song] */
  musicUnit?: 'album' | 'song' | null
  /** [spec: music/get/songs/song-release-of-its-length] */
  lengthMs?: number | null
  subject?: ReleaseSubject | null
}

/** [spec: requests/manual-search-same-plan] */
export interface ReleaseSearchAsked {
  queries: string[]
  target: FulfilmentTarget
}

// [spec: indexing/search/manual-streamed]
export type ReleaseSearchEvent =
  | { type: 'progress'; items: ReleaseFull[]; failedSources: string[]; completed: number; total: number }
  | { type: 'done'; search?: ReleaseSearchAsked; snapshotId: string; expiresAt: string }
  | { type: 'problem'; status: number; problemType: string; title: string; detail: string }

export interface ReleaseSubject {
  titles: string[]
  year: string | null
  imdbId: string | null
  tmdbId: number | null
  creators?: string[]
}

export type { RejectionReason }

export interface ReleaseVerdict {
  release: IndexerSearchItem
  accepted: boolean
  reason: RejectionReason | null
  grade: string | null
  browserPlayable: boolean
}

export interface ReleasePick {
  release: IndexerSearchItem
  grade: string
  browserPlayable: boolean
}

export interface JudgeOptions {
  downloadable?: boolean | ((release: IndexerSearchItem) => boolean)
}

export function pickRelease(
  rules: FulfilmentRules,
  target: FulfilmentTarget,
  releases: readonly IndexerSearchItem[],
  options: JudgeOptions = {},
): ReleasePick | null {
  return rankReleases(rules, target, releases, options)[0] ?? null
}

const SOURCE_TIER_RANK: Record<ReleaseSourceTier, number> = { excellent: 0, good: 0, watchable: 1, unknown: 2, poor: 3 }

export function rankReleases(
  rules: FulfilmentRules,
  target: FulfilmentTarget,
  releases: readonly IndexerSearchItem[],
  options: JudgeOptions = {},
): ReleasePick[] {
  const order = gradeOrder(rules, target)
  const seen = new Set<string>()
  const accepted: ReleasePick[] = []
  for (const verdict of releases.map((release) => judgeRelease(rules, target, release, options))) {
    if (!verdict.accepted || !verdict.grade) continue
    const key = releaseIdentity(verdict.release)
    if (seen.has(key)) continue
    seen.add(key)
    accepted.push({ release: verdict.release, grade: verdict.grade, browserPlayable: verdict.browserPlayable })
  }
  const wantChinese =
    target.kind === 'movie' || target.kind === 'tv' ? rules.video.subtitles === 'prefer-chinese' : false
  const preferPlayable = (target.kind === 'movie' || target.kind === 'tv') && rules.video.preferBrowserPlayable
  // [spec: indexing/rules/rules-pick]
  const quality = (release: IndexerSearchItem) => SOURCE_TIER_RANK[analyzeIndexerRelease(release).source.tier]
  return accepted.sort(
    (a, b) =>
      order.indexOf(a.grade) - order.indexOf(b.grade) ||
      quality(a.release) - quality(b.release) ||
      (preferPlayable ? Number(b.browserPlayable) - Number(a.browserPlayable) : 0) ||
      (wantChinese ? Number(hasChinese(b.release)) - Number(hasChinese(a.release)) : 0) ||
      (b.release.seeders ?? 0) - (a.release.seeders ?? 0) ||
      analyzeIndexerRelease(b.release).score - analyzeIndexerRelease(a.release).score,
  )
}

export interface RejectionSummary {
  found: number
  rejections: RejectionReason[]
}

export function summarizeRejections(
  rules: FulfilmentRules,
  target: FulfilmentTarget,
  releases: readonly IndexerSearchItem[],
  options: JudgeOptions = {},
): RejectionSummary | null {
  if (releases.length === 0) return null
  const counts = new Map<RejectionReason, number>()
  for (const verdict of releases.map((release) => judgeRelease(rules, target, release, options))) {
    if (verdict.reason) counts.set(verdict.reason, (counts.get(verdict.reason) ?? 0) + 1)
  }
  const rejections = [...counts].sort((a, b) => b[1] - a[1]).map(([reason]) => reason)
  return { found: releases.length, rejections }
}

export function judgeRelease(
  rules: FulfilmentRules,
  target: FulfilmentTarget,
  release: IndexerSearchItem,
  options: JudgeOptions = {},
): ReleaseVerdict {
  const verdict = (reason: RejectionReason | null, grade: string | null, browserPlayable = false): ReleaseVerdict => ({
    release,
    accepted: reason === null,
    reason,
    grade,
    browserPlayable,
  })
  // [spec: indexing/indexers/usenet-never-picked]
  if (isUsenetRelease(release)) return verdict('usenet', null)
  const downloadable = typeof options.downloadable === 'function' ? options.downloadable(release) : options.downloadable
  if (
    !downloadable &&
    !releaseMagnet(release) &&
    !releaseHttpLink(release) &&
    !release.resourceRef &&
    !isShareRelease(release)
  )
    return verdict('no-magnet', null)
  if (target.kind === 'music') {
    const format = musicFormat(release.title)
    if (target.musicUnit === 'album' && release.track) return verdict('single-song', format)
    if (target.subject) {
      if (!releaseNamesSubject(release, target.subject, target.kind)) return verdict('wrong-title', format)
      if (!namesWantedPerformance(release.title, target.subject.titles)) return verdict('wrong-version', format)
    }
    if (target.musicUnit === 'song' && farFromLength(release.durationMs, target.lengthMs ?? null))
      return verdict('wrong-version', format)
    return judgeMusic(rules.music, release, verdict)
  }
  if (target.kind === 'book') {
    const tags = target.subject
      ? bookReleaseTags(release.title, target.subject.titles, target.subject.creators)
      : release.title
    if (tags === null) {
      const grade = target.bookFormat === 'audiobook' ? audiobookFormat(release.title) : ebookFormat(release.title)
      return verdict('wrong-title', grade)
    }
    return target.bookFormat === 'audiobook' ? judgeAudiobook(tags, verdict) : judgeBook(rules.book, tags, verdict)
  }

  const video = rules.video
  const tier = videoTier(release)
  const playable = isBrowserPlayable(release)
  if (target.subject && !releaseNamesSubject(release, target.subject, target.kind)) {
    return verdict('wrong-title', tier, playable)
  }
  // [spec: indexing/rules/film-release-names-the-work]
  if (isOtherVideoEdition(release.title, target.subject?.titles ?? [])) return verdict('wrong-version', tier, playable)
  if (target.kind === 'tv' && target.seasonNumber != null && !fitsSeason(release.title, target)) {
    return verdict('wrong-season', tier, playable)
  }
  if (hasExcludedWord(release.title, video.excludedWords)) return verdict('excluded-word', tier, playable)
  if (isTorrentRelease(release) && (release.seeders ?? 0) < video.minSeeders)
    return verdict('too-few-seeders', tier, playable)
  if (video.maxSizeGb !== null && release.size !== null) {
    const episodes = target.kind === 'tv' && isSeasonPack(release.title) ? target.episodeCount : 1
    if (release.size / Math.max(1, episodes ?? 1) > video.maxSizeGb * 1024 ** 3) {
      return verdict('too-large', tier, playable)
    }
  }
  if (!tier) return verdict('tier-unknown', tier, playable)
  if (!video.tiers.includes(tier)) return verdict('tier-not-wanted', tier, playable)
  if (video.audio === 'original' && isDubbed(release.title)) return verdict('dubbed', tier, playable)
  if (video.subtitles === 'require-chinese' && !hasChinese(release))
    return verdict('no-chinese-subtitles', tier, playable)
  return verdict(null, tier, playable)
}

export function releaseNamesSubject(
  release: Pick<IndexerSearchItem, 'title'> & Partial<Pick<IndexerSearchItem, 'imdbId' | 'tmdbId'>>,
  subject: ReleaseSubject,
  kind: FulfilmentTarget['kind'],
): boolean {
  if (kind === 'book') return bookReleaseTags(release.title, subject.titles, subject.creators) !== null
  const imdb = Number(/^tt(\d+)$/i.exec(subject.imdbId ?? '')?.[1] ?? 0)
  if (release.imdbId && imdb > 0) return release.imdbId === imdb
  if (release.tmdbId && subject.tmdbId) return release.tmdbId === subject.tmdbId
  const text = matchText(release.title)
  if (kind === 'movie' || kind === 'tv') {
    if (!namesVideoWork(release.title, subject.titles, kind, subject.year)) return false
  } else if (!subject.titles.some((title) => namesTitle(text, title))) return false
  if (
    subject.creators &&
    subject.creators.length > 0 &&
    !subject.creators.some((creator) => namesTitle(text, creator))
  ) {
    return false
  }
  if (kind !== 'movie') return true
  if (/(^| )(collection|合集)( |$)/.test(text)) return false
  if (/\b(19|20)\d{2}\s*[-–]\s*(19|20)\d{2}\b/.test(release.title)) return false
  const wanted = Number(subject.year)
  const years = text.match(/\b(19|20)\d{2}\b/g)
  if (!wanted || !years) return true
  return years.some((year) => Math.abs(Number(year) - wanted) <= 1)
}

const LENGTH_TOLERANCE_MS = 10_000
const LENGTH_TOLERANCE_SHARE = 0.05

// [spec: music/get/songs/song-release-of-its-length]
export function farFromLength(actualMs: number | undefined, wantedMs: number | null): boolean {
  if (wantedMs === null) return false
  return Math.abs((actualMs ?? wantedMs) - wantedMs) > Math.max(LENGTH_TOLERANCE_MS, wantedMs * LENGTH_TOLERANCE_SHARE)
}

function namesTitle(text: string, title: string): boolean {
  const name = matchText(title).replace(/^(the|a|an) (?=\S)/, '')
  if (!name) return false
  if (/[\u4e00-\u9fff]/.test(name)) return text.includes(name)
  return ` ${text} `.includes(` ${name} `)
}

export function videoTier(release: Pick<IndexerSearchItem, 'title'> & Partial<IndexerSearchItem>): VideoTier | null {
  const analysis = analyzeIndexerRelease(asAnalysisInput(release))
  if (analysis.resolution.id === '2160p') return analysis.hdr && analysis.hdr !== 'SDR' ? '2160p-hdr' : '2160p'
  if (analysis.resolution.id === '1080p') return '1080p'
  if (analysis.resolution.id === '720p') return '720p'
  return null
}

export function videoTierRank(tier: VideoTier | null): number {
  return tier ? VIDEO_TIERS.length - VIDEO_TIERS.indexOf(tier) : -1
}

const UPGRADE_SCALES = {
  video: VIDEO_TIERS,
  music: MUSIC_FORMATS,
  ebook: EBOOK_FORMATS,
  audiobook: AUDIOBOOK_FORMATS,
} as const

export type UpgradeKind = keyof typeof UPGRADE_SCALES

export function formatRank(kind: UpgradeKind, value: string | null | undefined): number {
  if (!value) return -1
  const scale = UPGRADE_SCALES[kind] as readonly string[]
  const index = scale.indexOf(value)
  return index < 0 ? -1 : scale.length - index
}

export function isUpgrade(
  rules: FulfilmentRules,
  kind: UpgradeKind,
  current: string | null,
  candidate: string | null,
): boolean {
  if (!rules.automation.upgrade || !candidate) return false
  const ceiling = formatRank(kind, rules.automation.upgradeCeiling[kind])
  const have = formatRank(kind, current)
  const next = formatRank(kind, candidate)
  return have < ceiling && next > have && next <= ceiling
}

export function isBrowserPlayable(release: Pick<IndexerSearchItem, 'title'> & Partial<IndexerSearchItem>): boolean {
  const analysis = analyzeIndexerRelease(asAnalysisInput(release))
  if (analysis.source.id === 'bdmv' || analysis.source.id === 'remux') return false
  if (analysis.codec !== 'x264' && analysis.codec !== 'AV1') return false
  return !analysis.audio || ['AAC', 'AC3', 'EAC3', 'MP3', 'FLAC'].includes(analysis.audio)
}

export function releaseMagnet(release: IndexerSearchItem): { uri: string; infoHash: string } | null {
  const fromMagnet = release.magnetUrl ? /xt=urn:btih:([0-9a-f]{40})/i.exec(release.magnetUrl)?.[1] : undefined
  if (fromMagnet && release.magnetUrl) return { uri: release.magnetUrl, infoHash: fromMagnet.toLowerCase() }
  const hash = release.infoHash?.trim()
  if (hash && /^[0-9a-f]{40}$/i.test(hash)) {
    return { uri: `magnet:?xt=urn:btih:${hash.toLowerCase()}`, infoHash: hash.toLowerCase() }
  }
  return null
}

export function isFileRelease(release: Pick<IndexerSearchItem, 'protocol'>): boolean {
  return release.protocol === 'http'
}

export function isShareRelease(release: Pick<IndexerSearchItem, 'protocol'>): boolean {
  return release.protocol === 'cloudshare'
}

/** [spec: indexing/indexers/usenet-never-picked] */
export function isUsenetRelease(release: Pick<IndexerSearchItem, 'protocol'>): boolean {
  return release.protocol?.toLowerCase() === 'usenet'
}

export function isTorrentRelease(release: Pick<IndexerSearchItem, 'protocol'>): boolean {
  return !isFileRelease(release) && !isShareRelease(release) && !isUsenetRelease(release)
}

export function releaseHttpLink(release: Pick<IndexerSearchItem, 'protocol' | 'downloadUrl'>): string | null {
  if (!isFileRelease(release) || !release.downloadUrl) return null
  return /^https?:\/\//i.test(release.downloadUrl) ? release.downloadUrl : null
}

export function releaseFacts(release: IndexerSearchItem): {
  quality: string | null
  source: string | null
  hdr: string | null
  codec: string | null
  sizeBytes: number | null
  seeders: number | null
  indexer: string
} {
  const analysis = analyzeIndexerRelease(asAnalysisInput(release))
  return {
    quality: analysis.resolution.id === 'other' ? null : analysis.resolution.id,
    source: analysis.source.id === 'unknown' ? null : analysis.source.label,
    hdr: analysis.hdr && analysis.hdr !== 'SDR' ? analysis.hdr : null,
    codec: analysis.codec,
    sizeBytes: release.size,
    seeders: release.seeders,
    indexer: releaseSourceLabel(release),
  }
}

function judgeMusic(
  rules: MusicRules,
  release: IndexerSearchItem,
  verdict: (reason: RejectionReason | null, grade: string | null) => ReleaseVerdict,
): ReleaseVerdict {
  const format = musicFormat(release.title)
  if (isTorrentRelease(release) && (release.seeders ?? 0) < rules.minSeeders) return verdict('too-few-seeders', format)
  if (!format || !rules.formats.includes(format)) return verdict('format-not-wanted', format)
  return verdict(null, format)
}

function judgeBook(
  rules: BookRules,
  tags: string,
  verdict: (reason: RejectionReason | null, grade: string | null) => ReleaseVerdict,
): ReleaseVerdict {
  const format = ebookFormat(tags)
  if (!format || !rules.ebookFormats.includes(format)) return verdict('format-not-wanted', format)
  return verdict(null, format)
}

function judgeAudiobook(
  tags: string,
  verdict: (reason: RejectionReason | null, grade: string | null) => ReleaseVerdict,
): ReleaseVerdict {
  const format = audiobookFormat(tags)
  if (!format) return verdict('format-not-wanted', null)
  return verdict(null, format)
}

function gradeOrder(rules: FulfilmentRules, target: FulfilmentTarget): string[] {
  if (target.kind === 'music') return rules.music.formats.filter(Boolean) as string[]
  if (target.kind === 'book' && target.bookFormat === 'audiobook') {
    return [rules.book.audiobookFormat, ...AUDIOBOOK_FORMATS.filter((format) => format !== rules.book.audiobookFormat)]
  }
  if (target.kind === 'book') return rules.book.ebookFormats.filter(Boolean) as string[]
  return rules.video.tiers.filter(Boolean) as string[]
}

const BIT_DEPTH_SAMPLE_RATE = /\b\d{1,2}\s?-?\s?BITS?\s*\/?\s*\d{2,3}(?:\.\d+)?\s?KHZ\b/
const LOSSY_CODEC = /\bM4A\b|\bOGG\b|\bOGA\b|\bOPUS\b|\bWMA\b|\bE?-?AC-?3\b|\bVORBIS\b|\bMP2\b|\bATRAC\b|\bAAC\b/

export function musicFormat(title: string): MusicFormat | null {
  const text = title.toUpperCase()
  if (/\bFLAC\b|\bALAC\b|LOSSLESS|无损/.test(text)) return 'flac'
  if (/\b320\s?(K|KBPS)\b|MP3[ ._-]?320/.test(text)) return 'mp3-320'
  if (/\bMP3\b/.test(text)) return 'mp3'
  if (LOSSY_CODEC.test(text)) return null
  if (BIT_DEPTH_SAMPLE_RATE.test(text)) return 'flac'
  return null
}

export function audiobookFormat(title: string): AudiobookFormat | null {
  const text = title.toLowerCase()
  if (/\bm4b\b/.test(text)) return 'm4b'
  if (/\bmp3\b/.test(text)) return 'mp3'
  if (/audio\s?book|有声书|有聲書/.test(text) && !/\b(epub|pdf|mobi|azw3)\b/.test(text)) return 'mp3'
  return null
}

export function ebookFormat(title: string): EbookFormat | null {
  const text = title.toLowerCase()
  for (const format of EBOOK_FORMATS) if (new RegExp(`\\b${format}\\b`).test(text)) return format
  return null
}

function fitsSeason(title: string, target: FulfilmentTarget): boolean {
  const season = target.seasonNumber ?? 0
  if (target.episodeNumber) {
    const match = /S(\d{1,2})E(\d{1,3})/i.exec(title)
    if (match) return Number(match[1]) === season && Number(match[2]) === target.episodeNumber
  }
  return releaseCoversSeason(title, season)
}

function isSeasonPack(title: string): boolean {
  return !/S\d{1,2}E\d{1,3}/i.test(title)
}

function hasExcludedWord(title: string, words: readonly string[]): boolean {
  const tokens = title.toUpperCase().split(/[^A-Z0-9一-鿿]+/)
  return words.some((word) => {
    const wanted = word.trim().toUpperCase()
    if (!wanted) return false
    return /^[A-Z0-9]+$/.test(wanted) ? tokens.includes(wanted) : title.toUpperCase().includes(wanted)
  })
}

function isDubbed(title: string): boolean {
  return /\bDUBBED\b|\bDUB\b|国语配音|国配|中配|配音版/i.test(title)
}

function hasChinese(release: IndexerSearchItem): boolean {
  const analysis = analyzeIndexerRelease(asAnalysisInput(release))
  return (
    analysis.subtitles.includes('CHS') ||
    analysis.subtitles.includes('CHT') ||
    /中字|中文字幕|简繁|双语|简中|繁中|\bCHS\b|\bCHT\b/i.test(release.title)
  )
}

function releaseIdentity(release: IndexerSearchItem): string {
  return releaseMagnet(release)?.infoHash ?? release.id
}

function asAnalysisInput(release: Pick<IndexerSearchItem, 'title'> & Partial<IndexerSearchItem>) {
  return {
    title: release.title,
    fileName: release.fileName ?? null,
    categories: release.categories ?? [],
    indexerFlags: release.indexerFlags ?? [],
    seeders: release.seeders ?? null,
    publishDate: release.publishDate ?? null,
    size: release.size ?? null,
    imdbId: release.imdbId ?? null,
    tmdbId: release.tmdbId ?? null,
    tvdbId: release.tvdbId ?? null,
  }
}
