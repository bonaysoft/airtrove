import { normalizeReleaseText } from './indexer-search'

/** [spec: indexing/rules/film-release-names-the-work] */
export function namesVideoWork(
  releaseTitle: string,
  titles: readonly string[],
  kind: 'movie' | 'tv',
  year: string | null,
): boolean {
  const names = titles.map((title) => withoutArticle(matchText(title))).filter(Boolean)
  const exactYear = Boolean(year && ` ${matchText(releaseTitle)} `.includes(` ${year} `))
  const context: Context = { names, kind, exactYear }
  const episodes = kind === 'movie' ? titles.flatMap(episodeName) : []
  return withoutLeadingTags(releaseTitle).some((head) => {
    const tokens = matchText(head).split(' ').filter(Boolean)
    return startPositions(tokens).some((start) => {
      const text = withoutArticle(tokens.slice(start).join(' '))
      if (names.some((name) => opensWith(text, name, head, context))) return true
      return episodes.some((episode) => opensWithEpisode(text, episode, head, context))
    })
  })
}
export function matchText(value: string): string {
  return normalizeReleaseText(value.normalize('NFKD').replace(/[\u0300-\u036f]/g, ''))
}
export function isOtherVideoEdition(releaseTitle: string, titles: readonly string[]): boolean {
  const marker = ` ${matchText(releaseTitle)} `.match(OTHER_EDITION)?.[1]
  return Boolean(marker && !titles.some((title) => ` ${matchText(title)} `.includes(` ${marker} `)))
}

interface EpisodeName {
  franchise: string
  subtitle: string
}

interface Context {
  names: string[]
  kind: 'movie' | 'tv'
  exactYear: boolean
}

const OTHER_EDITION =
  / (rifftrax|riff trax|riffed|mst3k|fanedit|fan edit|despeciali[sz]ed|semi speciali[sz]ed|team negative one|4k77|4k80|4k83|harmy) /

const CJK = /[\u4e00-\u9fff]/
const ARTICLE = /^(the|a|an) (?=\S)/
const SITE_TLDS = 'org|com|net|cc|me|to|tv|io|mx|info|xyz|top|co|vip|club|la|cn|ws|se|ru|is|ch|lol'
const LEADING_TAG = new RegExp(
  `^\\s*(?:[[【(（][^\\]】)）]*[\\]】)）]|(?:www\\.)?[a-z0-9-]+(?:\\.[a-z0-9-]+)?\\.(?:${SITE_TLDS})(?=[\\s\\-–—|_:]))[\\s\\-–—|_.:]*`,
  'i',
)
const SUBTITLE_SEPARATOR = /\s*[:;：]\s*|\s+[-–—]\s+|(?<=\S)[-–—](?=\S)/g

const MARKERS = new Set(
  (
    '4k 8k uhd hd fhd sd bluray blu bdrip brrip bd bd25 bd50 bdremux remux web webdl webrip dl hdtv hdrip ' +
    'dvdrip dvd dvdr dvd5 dvd9 dvdscr ldrip laserdisc hdtc hdts ts tc cam hdcam telesync x264 x265 h264 h265 ' +
    'hevc avc xvid divx hdr hdr10 dv dovi sdr 10bit 8bit mkv mp4 avi multi dual proper repack internal limited ' +
    'english eng french truefrench vff german italian ita spanish esp latino hindi russian chinese chs cht ' +
    'korean japanese subbed dubbed dub sub subs swesub nordic dk mandarin cantonese'
  ).split(' '),
)
const TV_MARKERS = new Set(['season', 'seasons', 'complete', 'series', 'episode', 'episodes'])
const EDITION_WORDS = new Set(
  (
    'extended remastered remaster unrated uncut theatrical directors director cut final edition original ' +
    'version restored criterion imax anniversary ultimate redux 3d hybrid open matte special'
  ).split(' '),
)
const COUNTRIES = new Set(['us', 'uk', 'au', 'nz', 'ca'])
const EPISODE_WORD = /^(episode|episodio|ep|part|chapter|chapitre)$/
const EPISODE_NUMBER = /^(\d{1,2}|x{0,2}(ix|iv|v?i{0,3}))$/
const SEQUEL_START = /^(episode|episodio|epizod|ep|part|chapter|chapitre|vol|volume|i{1,3}|iv|vi{0,3}|ix|x|\d{1,2})$/
const CJK_RELEASE_WORD =
  /^(国语|國語|粤语|粵語|中字|中英|双语|雙語|字幕|高清|蓝光|藍光|未删减|未刪減|导演剪辑|導演剪輯|加长|加長|特效|第|全集|英语|英語|日语|韩语|国英|台配|版)/

function opensWith(text: string, name: string, head: string, context: Context): boolean {
  if (!text.startsWith(name)) return false
  const after = text.slice(name.length)
  if (after && !after.startsWith(' ')) {
    if (!CJK.test(name) || (CJK.test(after[0]) && !CJK_RELEASE_WORD.test(after))) return false
  }
  return continuesAsRelease(after.trim().split(' ').filter(Boolean), name, head, context)
}

function episodeName(title: string): EpisodeName[] {
  const separator = [...title.matchAll(SUBTITLE_SEPARATOR)][0]
  if (separator?.index === undefined) return []
  const franchise = withoutArticle(matchText(title.slice(0, separator.index)))
  const subtitle = withoutArticle(matchText(title.slice(separator.index + separator[0].length)))
  return franchise && subtitle && !CJK.test(franchise) ? [{ franchise, subtitle }] : []
}
function opensWithEpisode(text: string, episode: EpisodeName, head: string, context: Context): boolean {
  if (!text.startsWith(`${episode.franchise} `)) return false
  const tokens = text.slice(episode.franchise.length).trim().split(' ')
  const skip = EPISODE_WORD.test(tokens[0]) ? 1 : 0
  if (!tokens[skip] || !EPISODE_NUMBER.test(tokens[skip])) return false
  const rest = withoutArticle(tokens.slice(skip + 1).join(' '))
  return opensWith(rest, episode.subtitle, head, context)
}

function continuesAsRelease(tokens: string[], name: string, head: string, context: Context): boolean {
  const extra: string[] = []
  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index]
    if (isMarker(token, context.kind)) break
    if (token === 'aka') break
    const other = context.names.find((candidate) => opensTokens(tokens.slice(index), candidate))
    if (other && extra.length === 0) {
      index += other.split(' ').length - 1
      continue
    }
    if (extra.length === 0 && inOtherScript(token, name)) break
    if (extra.length === 0 && EDITION_WORDS.has(token)) continue
    if (extra.length === 0 && context.kind === 'tv' && COUNTRIES.has(token)) continue
    if (extra.length === 0 && token === 's' && tokens[index - 1] === 'director') continue
    const next = tokens[index + 1] ?? ''
    if (/^(the|a|an)$/.test(token) && (isMarker(next, context.kind) || (extra.length === 0 && EDITION_WORDS.has(next))))
      continue
    extra.push(token)
  }
  if (extra.length === 0) return true
  if (context.kind !== 'movie' || !context.exactYear) return false
  return SEQUEL_START.test(extra[0]) || followedBySeparator(head, name)
}

function isMarker(token: string, kind: 'movie' | 'tv'): boolean {
  if (/^(19|20)\d{2}$/.test(token) || /^\d{3,4}[pi]$/.test(token) || MARKERS.has(token)) return true
  if (CJK.test(token) && CJK_RELEASE_WORD.test(token)) return true
  if (kind !== 'tv') return false
  return TV_MARKERS.has(token) || /^(s\d{1,2}(e\d{1,4})?|e\d{1,4}|\d{1,4})$/.test(token)
}
function inOtherScript(token: string, name: string): boolean {
  return CJK.test(name) ? /^[a-z]/.test(token) : CJK.test(token)
}

function opensTokens(tokens: string[], name: string): boolean {
  return ` ${withoutArticle(tokens.join(' '))} `.startsWith(` ${name} `)
}
function followedBySeparator(head: string, name: string): boolean {
  for (const match of head.matchAll(SUBTITLE_SEPARATOR)) {
    if (` ${withoutArticle(matchText(head.slice(0, match.index)))}`.endsWith(` ${name}`)) return true
  }
  return false
}
function withoutLeadingTags(title: string): string[] {
  const heads = [title]
  let head = title
  for (let step = 0; step < 4; step += 1) {
    const tag = LEADING_TAG.exec(head)?.[0]
    if (!tag) break
    head = head.slice(tag.length)
    heads.push(head)
  }
  return heads
}
function startPositions(tokens: string[]): number[] {
  const starts = [0]
  for (let index = 0; index < tokens.length && CJK.test(tokens[index]); index += 1) starts.push(index + 1)
  return starts
}

function withoutArticle(value: string): string {
  return value.replace(ARTICLE, '')
}
