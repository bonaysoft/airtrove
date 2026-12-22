import { describe, expect, it } from 'vitest'
import {
  audiobookFormat,
  DEFAULT_FULFILMENT_RULES,
  ebookFormat,
  type FulfilmentRules,
  isBrowserPlayable,
  isShareRelease,
  isTorrentRelease,
  isUpgrade,
  isUsenetRelease,
  judgeRelease,
  musicFormat,
  pickRelease,
  rankReleases,
  releaseFacts,
  releaseMagnet,
  releaseNamesSubject,
  storedFulfilmentRulesSchema,
  summarizeRejections,
  videoTier,
  videoTierRank,
} from './fulfilment-rules'
import type { IndexerSearchItem } from './types/acquisition'

const GB = 1024 ** 3
let next = 0

function release(title: string, overrides: Partial<IndexerSearchItem> = {}): IndexerSearchItem {
  next += 1
  return {
    id: `r${next}`,
    downloadTarget: null,
    title,
    fileName: null,
    indexer: 'Knaben',
    size: 4 * GB,
    seeders: 100,
    leechers: 0,
    files: 1,
    protocol: 'torrent',
    publishDate: null,
    downloadUrl: null,
    magnetUrl: null,
    infoUrl: null,
    infoHash: String(next).padStart(40, '0'),
    categories: [],
    categoryIds: [],
    indexerFlags: [],
    imdbId: null,
    tmdbId: null,
    tvdbId: null,
    ...overrides,
  }
}

function rules(
  video: Partial<FulfilmentRules['video']> = {},
  automation: Partial<FulfilmentRules['automation']> = {},
): FulfilmentRules {
  return {
    ...DEFAULT_FULFILMENT_RULES,
    video: { ...DEFAULT_FULFILMENT_RULES.video, ...video },
    automation: { ...DEFAULT_FULFILMENT_RULES.automation, ...automation },
  }
}

const film = { kind: 'movie' as const }

describe('fulfilment rules [spec: indexing/rules/rules-pick]', () => {
  it('takes the first wanted tier that has an acceptable release', () => {
    const uhd = release('Film.2023.2160p.WEB-DL.DV.HDR.H.265', { size: 7 * GB })
    const hd = release('Film.2023.1080p.WEB-DL.H.264', { seeders: 900 })
    expect(pickRelease(rules(), film, [hd, uhd])?.release).toBe(uhd)
    expect(pickRelease(rules(), film, [hd, uhd])?.grade).toBe('2160p-hdr')
    const sdr = release('Film.2023.2160p.WEB-DL.H.265', { size: 7 * GB })
    expect(pickRelease(rules(), film, [sdr, hd])?.release).toBe(hd)
    expect(pickRelease(rules({ tiers: ['2160p-hdr'] }), film, [hd])).toBeNull()
  })

  it('puts what a browser can play first within a tier, then Chinese subtitles, then seeders', () => {
    const hevc = release('Film.2023.1080p.BluRay.x265', { seeders: 900 })
    const avc = release('Film.2023.1080p.WEB-DL.AAC.H.264', { seeders: 100 })
    expect(pickRelease(rules({ tiers: ['1080p'] }), film, [hevc, avc])?.release).toBe(avc)
    expect(pickRelease(rules({ tiers: ['1080p'], preferBrowserPlayable: false }), film, [hevc, avc])?.release).toBe(
      hevc,
    )

    const chinese = release('Film.2023.1080p.BluRay.x265.CHS', { seeders: 50 })
    expect(pickRelease(rules({ tiers: ['1080p'], preferBrowserPlayable: false }), film, [hevc, chinese])?.release).toBe(
      chinese,
    )
    expect(
      pickRelease(rules({ tiers: ['1080p'], preferBrowserPlayable: false, subtitles: 'any' }), film, [hevc, chinese])
        ?.release,
    ).toBe(hevc)
  })

  it('puts a release of recommended source quality before one of unknown quality within a tier, whatever its seeders [spec: indexing/rules/rules-pick]', () => {
    const recommended = release('Film.2023.1080p.WEB-DL.H.264.AAC', { seeders: 8 })
    const unnamed = release('Film 2023 1080p H264 AAC EnG Chi', { seeders: 900 })
    const ranked = rankReleases(rules({ tiers: ['1080p'] }), film, [unnamed, recommended])
    expect(ranked.map((pick) => pick.release)).toEqual([recommended, unnamed])
  })

  it('never chooses too few seeders, too large, an excluded word, dubbed audio or a missing magnet', () => {
    const base = rules({ tiers: ['1080p'] })
    expect(judgeRelease(base, film, release('Film.1080p.WEB-DL', { seeders: 2 })).reason).toBe('too-few-seeders')
    expect(judgeRelease(base, film, release('Film.1080p.WEB-DL', { size: 9 * GB })).reason).toBe('too-large')
    expect(judgeRelease(base, film, release('Film.1080p.HD.TS.x264')).reason).toBe('excluded-word')
    expect(judgeRelease(base, film, release('Film.1080p.WEB-DL.DUBBED')).reason).toBe('dubbed')
    expect(judgeRelease(base, film, release('Film.1080p.WEB-DL', { infoHash: null })).reason).toBe('no-magnet')
    expect(
      judgeRelease(base, film, release('Film.1080p.WEB-DL', { infoHash: null, resourceRef: 'torrent-ref:v1:x' }))
        .accepted,
    ).toBe(true)
    expect(
      judgeRelease(base, film, release('Film.1080p.WEB-DL', { infoHash: null }), { downloadable: true }).accepted,
    ).toBe(true)
    expect(judgeRelease(base, film, release('Film.720p.WEB-DL')).reason).toBe('tier-not-wanted')
    expect(judgeRelease(base, film, release('Film (2020) WEB-DL')).reason).toBe('tier-unknown')
    expect(judgeRelease(base, film, release('Film (2020)', { fileName: 'Film.2020.1080p.WEB-DL.mkv' })).accepted).toBe(
      true,
    )
    expect(judgeRelease(rules({ subtitles: 'require-chinese' }), film, release('Film.1080p.WEB-DL')).reason).toBe(
      'no-chinese-subtitles',
    )
    expect(judgeRelease(base, film, release('Tsuki.2020.1080p.WEB-DL')).accepted).toBe(true)
    expect(
      judgeRelease(rules({ maxSizeGb: null, tiers: ['1080p'] }), film, release('F.1080p', { size: 90 * GB })).accepted,
    ).toBe(true)
  })

  it('takes a season pack or an episode of the requested season, with the size limit per episode', () => {
    const season = { kind: 'tv' as const, seasonNumber: 2, episodeCount: 10 }
    const base = rules({ tiers: ['1080p'] })
    const pack = release('Show.S02.1080p.WEB-DL.H.264', { size: 60 * GB })
    expect(judgeRelease(base, season, pack).accepted).toBe(true)
    expect(judgeRelease(base, season, release('Show.S01.1080p.WEB-DL')).reason).toBe('wrong-season')
    expect(judgeRelease(base, season, release('Show.S02.1080p.WEB-DL', { size: 100 * GB })).reason).toBe('too-large')
    const episode = { kind: 'tv' as const, seasonNumber: 2, episodeNumber: 7 }
    expect(judgeRelease(base, episode, release('Show.S02E07.1080p.WEB-DL')).accepted).toBe(true)
    expect(judgeRelease(base, episode, release('Show.S02E08.1080p.WEB-DL')).reason).toBe('wrong-season')
    const fromPack = { ...episode, episodeCount: 10 }
    expect(judgeRelease(base, fromPack, pack).accepted).toBe(true)
  })

  it('takes only releases of the wanted title, by the ids an indexer reports or else by name [spec: indexing/rules/release-of-title]', () => {
    const subject = {
      titles: ['The Zone of Interest', '利益区域'],
      year: '2023',
      imdbId: 'tt7160372',
      tmdbId: 467244,
    }
    const target = { kind: 'movie' as const, subject }
    const base = rules({ tiers: ['1080p'] })
    expect(judgeRelease(base, target, release('The.Zone.of.Interest.2023.1080p.WEB-DL')).accepted).toBe(true)
    expect(judgeRelease(base, target, release('Zone.of.Interest.2023.1080p.WEB-DL')).accepted).toBe(true)
    expect(judgeRelease(base, target, release('[利益区域].2023.1080p.WEB-DL')).accepted).toBe(true)
    expect(judgeRelease(base, target, release('The.Zone.of.Interest.2024.1080p')).accepted).toBe(true)
    expect(judgeRelease(base, target, release('The.Zone.of.Interest.1999.1080p')).reason).toBe('wrong-title')
    expect(judgeRelease(base, target, release('Interest.Rates.2023.1080p')).reason).toBe('wrong-title')
    expect(judgeRelease(base, target, release('The.Zone.of.Interest.Collection.1080p')).reason).toBe('wrong-title')
    expect(releaseNamesSubject({ title: 'Something else', imdbId: 7160372 }, subject, 'movie')).toBe(true)
    expect(releaseNamesSubject({ title: 'The Zone of Interest 2023', imdbId: 1 }, subject, 'movie')).toBe(false)
    expect(releaseNamesSubject({ title: 'Untitled', tmdbId: 467244 }, subject, 'movie')).toBe(true)
    expect(
      releaseNamesSubject({ title: 'Amelie.2001.1080p' }, { ...subject, titles: ['Amélie'], year: '2001' }, 'movie'),
    ).toBe(true)
    expect(
      releaseNamesSubject({ title: 'Severance.S02.1080p' }, { ...subject, titles: ['Severance'], year: '2022' }, 'tv'),
    ).toBe(true)
  })

  describe('a film release names the work at the start of its name [spec: indexing/rules/film-release-names-the-work]', () => {
    const base = rules({ tiers: ['2160p-hdr', '2160p', '1080p', '720p'], maxSizeGb: null })
    const starWars = {
      kind: 'movie' as const,
      subject: { titles: ['Star Wars', '星球大战'], year: '1977', imdbId: 'tt0076759', tmdbId: 11 },
    }
    const lastJedi = {
      kind: 'movie' as const,
      subject: {
        titles: ['Star Wars: The Last Jedi', '星球大战：最后的绝地武士'],
        year: '2017',
        imdbId: null,
        tmdbId: 181808,
      },
    }
    const reason = (target: typeof starWars | typeof lastJedi, title: string) =>
      judgeRelease(base, target, release(title)).reason

    it('takes only the film from the Holiday Special, a RiffTrax edition and the film', () => {
      const holiday = release('Rifftrax - The Star Wars Holiday Special (1978) 2160p HDR Ai Upscale MKV -Mesc')
      const riff = release('Star Wars The Last Jedi 2017 1080p Rifftrax 6ch 2ch x264')
      const film = release('Star.Wars.1977.1080p.BluRay')
      const verdicts = [holiday, riff, film].map((item) => judgeRelease(base, starWars, item))
      expect(verdicts.filter((verdict) => verdict.accepted).map((verdict) => verdict.release)).toEqual([film])
      for (const verdict of verdicts.slice(0, 2)) expect(['wrong-title', 'wrong-version']).toContain(verdict.reason)
      expect(pickRelease(base, starWars, [holiday, riff, film])?.release).toBe(film)
    })

    it('refuses another work that only mentions the title, and riffing or fan editions of the film itself', () => {
      expect(reason(starWars, 'The Star Wars Holiday Special (1978) 1080p WEB-DL')).toBe('wrong-title')
      expect(reason(starWars, 'The.Star.Wars.Holiday.Special.1978.1080p.BluRay')).toBe('wrong-title')
      expect(reason(starWars, 'Star.Wars.Holiday.Special.1978.720p')).toBe('wrong-title')
      expect(reason(lastJedi, 'Star Wars The Last Jedi 2017 1080p Rifftrax 6ch 2ch x264')).toBe('wrong-version')
      expect(reason(lastJedi, 'Star Wars The Last Jedi Cast Live Q&A (2017) 1080p BRRip 5.1 x264 -YTS')).toBe(
        'wrong-title',
      )
      expect(reason(starWars, 'Star Wars IV Semi-Specialised V3 (1977) [1080p] KK650 Regraded')).toBe('wrong-version')
      expect(reason(starWars, 'Star.Wars.1977.Despecialized.Edition.1080p')).toBe('wrong-version')
      expect(reason(starWars, 'Star.Wars.1977-1983.BluRay.1080p.DTS-ES.x264-CHD')).toBe('wrong-title')
      expect(reason(starWars, 'STAR WARS SAGA 1977 2005 BluRay 1080p QEBS5 AAC51 PS3 MP4-FASM')).toBe('wrong-title')
      expect(reason(starWars, 'Star Wars Episode V The Empire Strikes Back 1980 1080p')).toBe('wrong-title')
    })

    it('still takes the film named with its edition before the year', () => {
      const bladeRunner = {
        kind: 'movie' as const,
        subject: { titles: ['Blade Runner'], year: '1982', imdbId: null, tmdbId: 78 },
      }
      for (const title of [
        'Blade.Runner.The.Final.Cut.1982.1080p.BluRay.x264',
        "Blade Runner Director's Cut 1982 1080p BluRay",
        'Blade.Runner.Directors.Cut.1982.720p',
      ]) {
        expect(judgeRelease(base, bladeRunner, release(title)).reason, title).toBeNull()
      }
    })

    it('still takes the film behind site tags, by its episode name, in Chinese and by its ids', () => {
      for (const title of [
        'Star Wars (1977) 1080p BRRip x264 -YTS',
        'Star Wars 1977 1080p BluRay DDP 5 1 10bit H 265-iVy',
        'www.UIndex.org    -    Star Wars 1977 1080p BluRay x264',
        '[YTS.MX] Star Wars (1977) [1080p]',
        'Star.Wars.Episode.IV.A.New.Hope.1977.720p.DSNP.WEBRip.x264',
        'Star Wars Episode IV - A New Hope (1977) 1080p BRRIP',
        'Star Wars 4 A New Hope 1977 1080p BluRay x264-OFT',
        'Star Wars: A New Hope 1977 1080p.BluRay.5.1.x264 . NVEE',
        'Star Wars IV (1977) MULTI HQ 1080p Blu-Ray x264 DTS-HD MSubs',
        '星球大战.Star.Wars.1977.1080p.BluRay',
        '[电影天堂www.dytt89.com]星球大战-1977_1080p.国语中字.mkv',
      ]) {
        expect(reason(starWars, title), title).toBeNull()
      }
      for (const title of [
        'Star.Wars.The.Last.Jedi.2017.1080p.BRRip.X264.AC3-EVO[N1C]',
        'Star Wars: The Last Jedi (2017) BluRay 1080p 5.1CH x264 Ganool',
        'Star Wars-The Last Jedi 2017 720p HDTS x264 AC3-M2Tv',
        '星球大战8：最后的绝地武士.国语.Star Wars The Last Jedi.2017.1080P.mp4',
      ]) {
        expect(reason(lastJedi, title), title).toBeNull()
      }
      expect(releaseNamesSubject({ title: 'Some Other Name 1999', tmdbId: 11 }, starWars.subject, 'movie')).toBe(true)
    })

    it.each([
      'Star.Wars.Episode.VIII.The.Last.Jedi.2017.1080p.BluRay.x264',
      'Star Wars Episode VIII - The Last Jedi (2017)',
      'Star Wars Episode 8 The Last Jedi 2017 1080p WEB-DL',
      'Star.Wars.Ep.VIII.The.Last.Jedi.2017.720p',
      'Star Wars: Episode VIII - The Last Jedi (2017) 2160p UHD',
      'Star Wars VIII The Last Jedi 2017 1080p',
      'Star Wars 8 The Last Jedi 2017 1080p',
      'Star.Wars.Part.VIII.The.Last.Jedi.2017.1080p',
    ])('takes the film named with its episode number between the franchise and its subtitle: %s', (title) => {
      expect(releaseNamesSubject({ title }, lastJedi.subject, 'movie')).toBe(true)
      expect(['wrong-title', 'wrong-version']).not.toContain(reason(lastJedi, title))
    })

    it.each([
      ['Star.Wars.Episode.VII.The.Force.Awakens.2015.1080p.BluRay', 'wrong-title'],
      ['Star.Wars.Episode.VIII.The.Force.Awakens.2017.1080p', 'wrong-title'],
      ['Star.Wars.Episode.VIII.2017.1080p', 'wrong-title'],
      ['Star Wars Episode VIII The Last Jedi Behind the Scenes 2017 1080p', 'wrong-title'],
      ['Star.Wars.Holiday.Special.2017.1080p', 'wrong-title'],
      ['Star Wars Episode VIII The Last Jedi 2017 1080p Rifftrax', 'wrong-version'],
    ])('still refuses another work of the franchise named with an episode number: %s', (title, want) => {
      expect(reason(lastJedi, title)).toBe(want)
    })

    it('keeps alternative and Chinese titles, a title followed by another of its titles, and season packs', () => {
      const dying = {
        kind: 'movie' as const,
        subject: { titles: ['Dying to Survive', '我不是药神'], year: '2018', imdbId: null, tmdbId: 489999 },
      }
      expect(judgeRelease(base, dying, release('我不是药神.Dying.to.Survive.2018.1080p.BluRay.x264')).accepted).toBe(
        true,
      )
      expect(
        judgeRelease(base, dying, release('[电影天堂www.dytt89.com]我不是药神-2018_1080p.国语中字.mp4')).accepted,
      ).toBe(true)
      expect(judgeRelease(base, dying, release('Dying.to.Survive.2018.1080p.WEB-DL')).accepted).toBe(true)
      expect(judgeRelease(base, dying, release('我不是药神外传.2019.1080p')).reason).toBe('wrong-title')
      const show = { titles: ['Severance', '人生切割术'], year: '2022', imdbId: null, tmdbId: 95396 }
      const season = { kind: 'tv' as const, seasonNumber: 2, episodeCount: 10, subject: show }
      for (const title of [
        'Severance.S02.1080p.WEB-DL.H.264',
        'Severance (2022) Season 2 1080p WEB-DL',
        'Severance.2022.S02.1080p.WEB-DL',
        '人生切割术 第二季 Severance S02 1080p',
      ]) {
        expect(judgeRelease(base, season, release(title, { size: 20 * GB })).accepted, title).toBe(true)
      }
      expect(judgeRelease(base, season, release('Severance.Behind.The.Scenes.S02.1080p')).reason).toBe('wrong-title')
    })
  })

  it('chooses albums and books by format', () => {
    const music = { kind: 'music' as const }
    const flac = release('Artist - Album (2020) [FLAC]', { seeders: 5 })
    const mp3 = release('Artist - Album (2020) [MP3 320]', { seeders: 50 })
    expect(pickRelease(DEFAULT_FULFILMENT_RULES, music, [mp3, flac])?.release).toBe(flac)
    expect(judgeRelease(DEFAULT_FULFILMENT_RULES, music, release('Artist - Album [FLAC]', { seeders: 1 })).reason).toBe(
      'too-few-seeders',
    )
    expect(judgeRelease(DEFAULT_FULFILMENT_RULES, music, release('Artist - Album [AAC]')).reason).toBe(
      'format-not-wanted',
    )
    const book = { kind: 'book' as const }
    const epub = release('Author - Title.epub')
    const pdf = release('Author - Title.pdf')
    expect(pickRelease(DEFAULT_FULFILMENT_RULES, book, [pdf, epub])?.release).toBe(epub)
    expect(judgeRelease(DEFAULT_FULFILMENT_RULES, book, release('Author - Title.mobi')).accepted).toBe(false)
    expect(musicFormat('Album MP3')).toBe('mp3')
    expect(musicFormat('Album')).toBeNull()
    expect(ebookFormat('Title.azw3')).toBe('azw3')
    expect(ebookFormat('Title')).toBeNull()
  })

  it('grades a release named only by its bit depth and sample rate as lossless [spec: indexing/rules/music-format-by-depth]', () => {
    const music = { kind: 'music' as const }
    expect(musicFormat('[1979,01,01] テレサ・テン - 甜蜜蜜 (1979) [24bit/96kHz] (鄧麗君,Teresa Teng)')).toBe('flac')
    expect(musicFormat('[2025.07.28] テレサ・テン - 君・依然在乎你 [24bit/96kHz]')).toBe('flac')
    for (const title of [
      'Album [24Bit 48kHz]',
      'Album [16bit/44.1kHz]',
      'Album [24-bit 192kHz]',
      'Album [24BIT/96KHZ]',
    ]) {
      expect(musicFormat(title)).toBe('flac')
    }
    expect(judgeRelease(DEFAULT_FULFILMENT_RULES, music, release('Album [24bit/96kHz]')).accepted).toBe(true)
    expect(musicFormat('Album [24bit/96kHz] MP3')).toBe('mp3')
    expect(musicFormat('Album [24bit/96kHz] MP3 320')).toBe('mp3-320')
    expect(musicFormat('Album [24bit/96kHz] 320k')).toBe('mp3-320')
    expect(musicFormat('Album [24bit/96kHz] AAC')).toBeNull()
    expect(musicFormat('Album [24bit/96kHz] M4A')).toBeNull()
    expect(musicFormat('Album [24bit/96kHz] OGG')).toBeNull()
    expect(musicFormat('Album [24bit/96kHz] OPUS')).toBeNull()
    expect(musicFormat('Album [24bit/96kHz] WMA')).toBeNull()
    expect(musicFormat('Album [24bit/96kHz] AC3')).toBeNull()
    expect(judgeRelease(DEFAULT_FULFILMENT_RULES, music, release('Album [24bit/96kHz] M4A')).reason).toBe(
      'format-not-wanted',
    )
    expect(musicFormat('Album [24bit/96kHz] FLAC')).toBe('flac')
    expect(musicFormat('Album [24bit/96kHz] ALAC')).toBe('flac')
    expect(judgeRelease(DEFAULT_FULFILMENT_RULES, music, release('Album [24bit/96kHz] AAC')).reason).toBe(
      'format-not-wanted',
    )
  })

  it("chooses an audiobook in the rules' format first, then the other", () => {
    const audiobook = { kind: 'book' as const, bookFormat: 'audiobook' as const }
    const mp3 = release('Author - Title (Audiobook) MP3', { seeders: 80 })
    const m4b = release('Author - Title [M4B]', { seeders: 2 })
    const named = release('Author - Title 有声书')
    expect(pickRelease(DEFAULT_FULFILMENT_RULES, audiobook, [mp3, m4b])?.release).toBe(m4b)
    const mp3First = {
      ...DEFAULT_FULFILMENT_RULES,
      book: { ...DEFAULT_FULFILMENT_RULES.book, audiobookFormat: 'mp3' as const },
    }
    expect(pickRelease(mp3First, audiobook, [m4b, mp3])?.release).toBe(mp3)
    expect(judgeRelease(DEFAULT_FULFILMENT_RULES, audiobook, named)).toMatchObject({ accepted: true, grade: 'mp3' })
    expect(judgeRelease(DEFAULT_FULFILMENT_RULES, audiobook, release('Author - Title.epub')).reason).toBe(
      'format-not-wanted',
    )
    expect(audiobookFormat('Title audiobook epub')).toBeNull()
    expect(judgeRelease(DEFAULT_FULFILMENT_RULES, { kind: 'book' }, m4b).accepted).toBe(false)
  })

  it('takes only a release of the album or the book asked for [spec: requests/release-names-the-work]', () => {
    const album = {
      titles: ['依然范特西', 'Still Fantasy'],
      creators: ['周杰倫', 'Jay Chou'],
      year: '2006',
      imdbId: null,
      tmdbId: null,
    }
    const music = { kind: 'music' as const, subject: album }
    expect(judgeRelease(DEFAULT_FULFILMENT_RULES, music, release('周杰伦 - 依然范特西 [FLAC]')).accepted).toBe(true)
    expect(judgeRelease(DEFAULT_FULFILMENT_RULES, music, release('周杰倫 - 依然范特西 (2006) [FLAC]')).accepted).toBe(
      true,
    )
    expect(
      judgeRelease(DEFAULT_FULFILMENT_RULES, music, release('Jay Chou - Still Fantasy [FLAC 24-48]')).accepted,
    ).toBe(true)
    expect(
      judgeRelease(DEFAULT_FULFILMENT_RULES, music, release('Nine Inch Nails - Nine Inch Noize (2026) [FLAC]')).reason,
    ).toBe('wrong-title')
    expect(judgeRelease(DEFAULT_FULFILMENT_RULES, music, release('依然范特西 (2006) [FLAC]')).reason).toBe(
      'wrong-title',
    )

    const book = {
      kind: 'book' as const,
      subject: { titles: ['活着', 'To Live'], year: '1993', imdbId: null, tmdbId: null },
    }
    expect(judgeRelease(DEFAULT_FULFILMENT_RULES, book, release('余华 - 活着.epub')).accepted).toBe(true)
    expect(judgeRelease(DEFAULT_FULFILMENT_RULES, book, release('To Live - Yu Hua.epub')).accepted).toBe(true)
    expect(
      judgeRelease(DEFAULT_FULFILMENT_RULES, book, release('Dungeon Crawler Carl by Matt Dinniman.epub')).reason,
    ).toBe('wrong-title')

    const audiobook = {
      ...book,
      bookFormat: 'audiobook' as const,
      subject: { ...book.subject, titles: ['Pride and Prejudice'] },
    }
    const single = release('Austen, Jane - Pride and Prejudice (Unabridged) MP3', { seeders: 1 })
    const bundles = [
      release('[Audiobook] 3 Jane Austen Books - Pride and Prejudice, Sense and Sensibility MP3'),
      release('Jane Austen - Pride and Prejudice, Emma, Persuasion [M4B]'),
      release('Jane Austen - Emma + Pride and Prejudice [M4B]'),
      release('Jane Austen Collection - Emma + Pride and Prejudice [M4B]'),
    ]
    expect(pickRelease(DEFAULT_FULFILMENT_RULES, audiobook, bundles)).toBeNull()
    expect(pickRelease(DEFAULT_FULFILMENT_RULES, audiobook, [...bundles, single])?.release).toBe(single)
    expect(
      judgeRelease(DEFAULT_FULFILMENT_RULES, audiobook, release('Pride and Prejudice, by Jane Austen, unabridged MP3'))
        .accepted,
    ).toBe(true)
    expect(judgeRelease(DEFAULT_FULFILMENT_RULES, book, release('余华作品合集 - 活着.epub')).reason).toBe('wrong-title')
    const omnibus = { ...book, subject: { ...book.subject, titles: ['The Complete Works of Shakespeare'] } }
    expect(
      judgeRelease(DEFAULT_FULFILMENT_RULES, omnibus, release('The Complete Works of Shakespeare.epub')).accepted,
    ).toBe(true)
  })

  it('matches a book whose author carries a nationality mark by the name alone [spec: books/filing/author-nationality-mark]', () => {
    const judge = (titles: string[], creators: string[], title: string) =>
      judgeRelease(
        DEFAULT_FULFILMENT_RULES,
        { kind: 'book', subject: { titles, creators, year: null, imdbId: null, tmdbId: null } },
        release(title),
      )
    expect(judge(['1984'], ['[英] 乔治·奥威尔'], '乔治·奥威尔 - 1984 (epub)').accepted).toBe(true)
    expect(judge(['闪灵'], ['(美) 斯蒂芬·金'], '斯蒂芬·金 - 闪灵.epub').accepted).toBe(true)
    expect(judge(['白夜行'], ['【日】东野圭吾'], '白夜行 - 东野圭吾.epub').accepted).toBe(true)
    expect(judge(['红楼梦'], ['［清］曹雪芹'], '曹雪芹 - 红楼梦.epub').accepted).toBe(true)
    expect(judge(['1984'], ['[英] 乔治·奥威尔'], '乔治·奥威尔 - 动物农场 (epub)').reason).toBe('wrong-title')
  })

  it('refuses an instrumental or a karaoke release unless it is the version asked for [spec: requests/release-not-another-version]', () => {
    const subject = { titles: ['Fearless'], creators: ['Taylor Swift'], year: '2008', imdbId: null, tmdbId: null }
    const music = { kind: 'music' as const, subject }
    expect(
      judgeRelease(DEFAULT_FULFILMENT_RULES, music, release('Taylor Swift - Fearless (2008) [FLAC]')).accepted,
    ).toBe(true)
    expect(
      judgeRelease(DEFAULT_FULFILMENT_RULES, music, release('Taylor Swift - Fearless (Instrumentals) (2009) [FLAC]'))
        .reason,
    ).toBe('wrong-version')
    expect(
      judgeRelease(DEFAULT_FULFILMENT_RULES, music, release('Taylor Swift - Fearless Karaoke [MP3 320]')).reason,
    ).toBe('wrong-version')
    expect(
      judgeRelease(DEFAULT_FULFILMENT_RULES, music, release('Taylor Swift - Fearless (Karaoke Version) [FLAC]')).reason,
    ).toBe('wrong-version')
    const asked = {
      kind: 'music' as const,
      subject: { ...subject, titles: ['Fearless: Instrumentals'] },
    }
    expect(
      judgeRelease(DEFAULT_FULFILMENT_RULES, asked, release('Taylor Swift - Fearless Instrumentals [FLAC]')).accepted,
    ).toBe(true)
  })

  it.each([
    'Live',
    'Remix',
    'Acoustic',
    'Remixes',
  ])('requires a request for the %s performance [spec: requests/release-not-another-version]', (version) => {
    const subject = { titles: ['OK Computer'], creators: ['Radiohead'], year: '1997', imdbId: null, tmdbId: null }
    const candidate = release(`Radiohead - OK Computer (${version}) [FLAC]`)
    const music = { kind: 'music' as const, subject }
    expect(judgeRelease(DEFAULT_FULFILMENT_RULES, music, candidate).reason).toBe('wrong-version')
    const wanted = { ...music, subject: { ...subject, titles: [`OK Computer (${version})`] } }
    expect(judgeRelease(DEFAULT_FULFILMENT_RULES, wanted, candidate).accepted).toBe(true)
  })

  it('checks every performance marker, including one following a requested version', () => {
    const subject = { titles: ['Alive (Acoustic)'], creators: ['Artist'], year: null, imdbId: null, tmdbId: null }
    const music = { kind: 'music' as const, subject }
    expect(judgeRelease(DEFAULT_FULFILMENT_RULES, music, release('Artist - Alive (Acoustic Live) FLAC')).reason).toBe(
      'wrong-version',
    )
  })

  it('recognizes translated credits and keeps a numeric book title distinct from a release year', () => {
    const book = {
      kind: 'book' as const,
      subject: {
        titles: ['1984', 'Nineteen Eighty-Four'],
        creators: ['George Orwell', '乔治·奥威尔'],
        year: '1949',
        imdbId: null,
        tmdbId: null,
      },
    }
    for (const title of ['[EPUB] 乔治·奥威尔 - 1984', 'Nineteen Eighty-Four by George Orwell (1949) [EPUB]']) {
      expect(judgeRelease(DEFAULT_FULFILMENT_RULES, book, release(title)).accepted).toBe(true)
    }
  })

  it('lists one choice per torrent, best first', () => {
    const a = release('Film.1080p.WEB-DL.H.264', { seeders: 10, infoHash: 'a'.repeat(40) })
    const same = release('Film.1080p.WEB-DL.H.264 (mirror)', { seeders: 20, infoHash: 'a'.repeat(40) })
    const b = release('Film.1080p.WEB-DL.H.264.v2', { seeders: 30 })
    expect(rankReleases(rules({ tiers: ['1080p'] }), film, [a, same, b]).map((pick) => pick.release)).toEqual([b, a])
  })

  it('upgrades only above what is held and not above the ceiling', () => {
    const upgraded = rules(
      {},
      { upgrade: true, upgradeCeiling: { ...DEFAULT_FULFILMENT_RULES.automation.upgradeCeiling, video: '2160p' } },
    )
    expect(isUpgrade(upgraded, 'video', '1080p', '2160p')).toBe(true)
    expect(isUpgrade(upgraded, 'video', '1080p', '2160p-hdr')).toBe(false)
    expect(isUpgrade(upgraded, 'video', '2160p', '2160p-hdr')).toBe(false)
    expect(isUpgrade(upgraded, 'video', null, '720p')).toBe(true)
    expect(isUpgrade(rules(), 'video', '1080p', '2160p')).toBe(false)
    expect(videoTierRank(null)).toBe(-1)
  })

  it("ranks an upgrade on each kind's own scale", () => {
    const upgraded = rules({}, { upgrade: true })
    expect(isUpgrade(upgraded, 'music', 'mp3', 'flac')).toBe(true)
    expect(isUpgrade(upgraded, 'music', 'flac', 'flac')).toBe(false)
    expect(isUpgrade(upgraded, 'ebook', 'pdf', 'epub')).toBe(true)
    expect(isUpgrade(upgraded, 'audiobook', 'mp3', 'm4b')).toBe(true)
    const musicCeiling = rules(
      {},
      {
        upgrade: true,
        upgradeCeiling: { ...DEFAULT_FULFILMENT_RULES.automation.upgradeCeiling, music: 'mp3-320' },
      },
    )
    expect(isUpgrade(musicCeiling, 'music', 'mp3', 'flac')).toBe(false)
    expect(isUpgrade(musicCeiling, 'music', 'mp3', 'mp3-320')).toBe(true)
  })

  it('reads tiers, browser playability, magnets and facts from release names', () => {
    expect(videoTier({ title: 'Film.2160p.DV.HDR' })).toBe('2160p-hdr')
    expect(videoTier({ title: 'Film.720p' })).toBe('720p')
    expect(videoTier({ title: 'Film.480p' })).toBeNull()
    expect(isBrowserPlayable({ title: 'Film.1080p.BluRay.REMUX.AVC' })).toBe(false)
    expect(isBrowserPlayable({ title: 'Film.1080p.WEB-DL.H.264.DTS' })).toBe(false)
    expect(isBrowserPlayable({ title: 'Film.1080p.WEB-DL.H.264' })).toBe(true)
    const hash = 'C'.repeat(40)
    expect(releaseMagnet(release('x', { magnetUrl: `magnet:?xt=urn:btih:${hash}`, infoHash: null }))).toEqual({
      uri: `magnet:?xt=urn:btih:${hash}`,
      infoHash: hash.toLowerCase(),
    })
    expect(releaseMagnet(release('x', { infoHash: 'nope' }))).toBeNull()
    expect(releaseFacts(release('Film.2160p.WEB-DL.DV.HDR.H.265', { seeders: 486 }))).toMatchObject({
      quality: '2160p',
      source: 'WEB-DL',
      hdr: 'HDR',
      codec: 'x265',
      seeders: 486,
      indexer: 'Knaben',
    })
    expect(releaseFacts(release('Something'))).toMatchObject({ quality: null, source: null, hdr: null })
  })
})

describe('HTTP releases [spec: indexing/releases/http-release]', () => {
  const song = {
    kind: 'music' as const,
    subject: { titles: ['Paranoid Android'], creators: ['Radiohead'], year: null, imdbId: null, tmdbId: null },
  }
  const file = (title: string, overrides: Partial<IndexerSearchItem> = {}) =>
    release(title, {
      protocol: 'http',
      downloadUrl: 'https://index.test/dl/token',
      seeders: null,
      infoHash: null,
      ...overrides,
    })

  it('takes a file served at a web link without a magnet or seeders, graded by the format its title names', () => {
    const flac = file('Radiohead - Paranoid Android [FLAC]')
    const mp3 = file('Radiohead - Paranoid Android [MP3 320]')
    expect(judgeRelease(DEFAULT_FULFILMENT_RULES, song, flac)).toMatchObject({ accepted: true, grade: 'flac' })
    expect(pickRelease(DEFAULT_FULFILMENT_RULES, song, [mp3, flac])?.release).toBe(flac)
    expect(judgeRelease(DEFAULT_FULFILMENT_RULES, song, file('Radiohead - Paranoid Android [MP3]')).reason).toBe(
      'format-not-wanted',
    )
    expect(judgeRelease(DEFAULT_FULFILMENT_RULES, film, file('Movie.2023.1080p.WEB-DL.x264')).accepted).toBe(true)
  })

  it('still refuses another song, and a release with neither a magnet nor a web link', () => {
    expect(judgeRelease(DEFAULT_FULFILMENT_RULES, song, file('Radiohead - Airbag [FLAC]')).reason).toBe('wrong-title')
    expect(judgeRelease(DEFAULT_FULFILMENT_RULES, song, file('Muse - Paranoid Android [FLAC]')).reason).toBe(
      'wrong-title',
    )
    const torrentLink = file('Radiohead - Paranoid Android [FLAC]', { protocol: 'torrent' })
    const notWeb = file('Radiohead - Paranoid Android [FLAC]', { downloadUrl: 'ftp://index.test/song.flac' })
    expect(judgeRelease(DEFAULT_FULFILMENT_RULES, song, torrentLink).reason).toBe('no-magnet')
    expect(judgeRelease(DEFAULT_FULFILMENT_RULES, song, notWeb).reason).toBe('no-magnet')
    expect(
      judgeRelease(DEFAULT_FULFILMENT_RULES, song, release('Radiohead - Paranoid Android [FLAC]', { seeders: 1 }))
        .reason,
    ).toBe('too-few-seeders')
  })
})

describe('one song of an album [spec: music/get/albums/album-not-taken-from-one-song]', () => {
  const subject = { titles: ['Blue'], creators: ['Joni Mitchell'], year: '1971', imdbId: null, tmdbId: null }
  const titleSong = release('Joni Mitchell - Blue [FLAC]', {
    protocol: 'http',
    downloadUrl: 'https://index.test/dl/blue',
    infoHash: null,
    track: 'Blue',
  })

  it('turns a release of one song down for an album, with a reason of its own', () => {
    const album = { kind: 'music' as const, musicUnit: 'album' as const, subject }
    expect(judgeRelease(DEFAULT_FULFILMENT_RULES, album, titleSong)).toMatchObject({
      accepted: false,
      reason: 'single-song',
    })
    expect(pickRelease(DEFAULT_FULFILMENT_RULES, album, [titleSong])).toBeNull()
  })

  it('still takes a whole album release, and the song release for its song', () => {
    const album = { kind: 'music' as const, musicUnit: 'album' as const, subject }
    expect(judgeRelease(DEFAULT_FULFILMENT_RULES, album, release('Joni Mitchell - Blue (1971) [FLAC]')).accepted).toBe(
      true,
    )
    const song = { kind: 'music' as const, musicUnit: 'song' as const, subject }
    expect(judgeRelease(DEFAULT_FULFILMENT_RULES, song, titleSong).accepted).toBe(true)
  })
})

describe('a song release of its length [spec: music/get/songs/song-release-of-its-length]', () => {
  const subject = { titles: ['伤声'], creators: ['许嵩'], year: null, imdbId: null, tmdbId: null }
  const song = { kind: 'music' as const, musicUnit: 'song' as const, subject, lengthMs: 264_000 }
  const songRelease = (title: string, durationMs?: number) =>
    release(title, {
      protocol: 'http',
      downloadUrl: 'https://index.test/dl/song',
      infoHash: null,
      track: '伤声',
      ...(durationMs ? { durationMs } : {}),
    })

  it('turns down a release whose length filing would refuse, as another version', () => {
    expect(
      judgeRelease(DEFAULT_FULFILMENT_RULES, song, songRelease('许嵩 - 伤声 (1.1x DJ 氛围版) [FLAC]', 148_000)),
    ).toMatchObject({
      accepted: false,
      reason: 'wrong-version',
    })
    expect(judgeRelease(DEFAULT_FULFILMENT_RULES, song, songRelease('许嵩 - 伤声 [FLAC]', 278_000)).reason).toBe(
      'wrong-version',
    )
  })

  it('takes a release within the filing tolerance, or one that gives no length', () => {
    expect(judgeRelease(DEFAULT_FULFILMENT_RULES, song, songRelease('许嵩 - 伤声 [FLAC]', 277_000)).accepted).toBe(true)
    expect(judgeRelease(DEFAULT_FULFILMENT_RULES, song, songRelease('许嵩 - 伤声 [FLAC]', 251_000)).accepted).toBe(true)
    expect(judgeRelease(DEFAULT_FULFILMENT_RULES, song, songRelease('许嵩 - 伤声 [FLAC]')).accepted).toBe(true)
    const unknown = { ...song, lengthMs: null }
    expect(judgeRelease(DEFAULT_FULFILMENT_RULES, unknown, songRelease('许嵩 - 伤声 [FLAC]', 148_000)).accepted).toBe(
      true,
    )
  })

  it('leaves an album judged by its titles alone', () => {
    const album = { kind: 'music' as const, musicUnit: 'album' as const, subject, lengthMs: 264_000 }
    expect(
      judgeRelease(DEFAULT_FULFILMENT_RULES, album, release('许嵩 - 伤声 [FLAC]', { durationMs: 2_000_000 })).accepted,
    ).toBe(true)
  })
})

describe('rejection summary', () => {
  it('counts what a search found and lists why the rules turned it down, most common first', () => {
    const wanted = rules({ minSeeders: 10 })
    expect(
      summarizeRejections(wanted, film, [
        release('Film.2023.1080p.WEB-DL', { seeders: 1 }),
        release('Film.2023.1080p.WEB-DL', { seeders: 2, infoHash: 'b'.repeat(40) }),
        release('Film.2023.CAM', { seeders: 50 }),
      ]),
    ).toEqual({ found: 3, rejections: ['too-few-seeders', 'excluded-word'] })
    expect(summarizeRejections(wanted, film, [])).toBeNull()
  })
})

describe('stored rules', () => {
  it('reads rules saved before retrying and upgrading were shared', () => {
    const legacy = {
      video: { ...DEFAULT_FULFILMENT_RULES.video, upgrade: true, retryEvery: '3d', upgradeCeiling: '2160p' },
      music: DEFAULT_FULFILMENT_RULES.music,
      book: DEFAULT_FULFILMENT_RULES.book,
    }

    expect(storedFulfilmentRulesSchema.parse(legacy)).toMatchObject({
      automation: { retryEvery: '3d', upgrade: true, upgradeCeiling: { video: '2160p' } },
      video: { tiers: DEFAULT_FULFILMENT_RULES.video.tiers },
    })
  })
})

describe('shares [spec: requests/share-same-rules]', () => {
  const share = (title: string, overrides: Partial<IndexerSearchItem> = {}) =>
    release(title, {
      protocol: 'cloudshare',
      provider: 'quark',
      downloadUrl: 'https://pan.quark.cn/s/abc',
      seeders: 0,
      infoHash: null,
      magnetUrl: null,
      ...overrides,
    })

  it('treats a cloudshare release as a share, not a torrent or file', () => {
    expect(isShareRelease(share('Film.2023.1080p'))).toBe(true)
    expect(isTorrentRelease(share('Film.2023.1080p'))).toBe(false)
    expect(isShareRelease(release('Film.2023.1080p'))).toBe(false)
    expect(isTorrentRelease(release('Film.2023.1080p'))).toBe(true)
  })

  it('accepts a share without seeders, which only constrain torrents', () => {
    expect(judgeRelease(rules(), film, share('Film.2023.1080p.WEB-DL.H.264'), {})).toMatchObject({
      accepted: true,
      grade: '1080p',
    })
    expect(judgeRelease(rules(), film, release('Film.2023.1080p.WEB-DL.H.264', { seeders: 0 }), {})).toMatchObject({
      accepted: false,
      reason: 'too-few-seeders',
    })
  })

  it('holds a share to the release rules of its title and tier', () => {
    const wanted = { kind: 'movie' as const, subject: { titles: ['Film'], year: '2023', imdbId: null, tmdbId: null } }
    expect(judgeRelease(rules(), wanted, share('Other.2023.1080p.WEB-DL.H.264'), {})).toMatchObject({
      accepted: false,
      reason: 'wrong-title',
    })
    expect(judgeRelease(rules(), wanted, share('Film.2023.720p.WEB-DL.H.264', { size: 20 * GB }), {})).toMatchObject({
      accepted: false,
      reason: 'too-large',
    })
  })
})

describe('Usenet releases [spec: indexing/indexers/usenet-never-picked]', () => {
  it('never accepts a Usenet release, even one the caller calls downloadable, and never counts it a torrent', () => {
    const usenet = release('Film.2023.1080p.WEB-DL.x264', { protocol: 'usenet', seeders: null })
    expect(isUsenetRelease(usenet)).toBe(true)
    expect(isTorrentRelease(usenet)).toBe(false)
    expect(isUsenetRelease(release('Film.2023.1080p.WEB-DL.x264'))).toBe(false)
    expect(judgeRelease(rules(), film, usenet, { downloadable: true })).toMatchObject({
      accepted: false,
      reason: 'usenet',
    })
    const torrent = release('Film.2023.720p.WEB-DL.x264')
    expect(pickRelease(rules(), film, [usenet, torrent], { downloadable: true })?.release).toBe(torrent)
  })
})
