export const musicArtworkCatalogs = ['netease', 'qqmusic', 'kugou', 'kuwo'] as const

const ARCHIVE = 'https://coverartarchive.org/'
const SIZE = '(-(250|500|1200))?'
const MBID = '[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}'
const COVER = new RegExp(`^((release|release-group)/${MBID}/(front|back)${SIZE}|release/${MBID}/\\d+${SIZE}\\.jpg)$`)

// [spec: music/library/covers-from-the-edge]
export function edgeCoverUrl(url: string, airmetaOrigin: string): string {
  if (!url.startsWith(ARCHIVE)) return url
  const path = url.slice(ARCHIVE.length)
  return COVER.test(path) ? `${airmetaOrigin}/api/music/covers/${path}` : url
}

export async function readAirMetaAnswer(response: Response, requestUrl: URL | string): Promise<unknown> {
  const { origin } = new URL(requestUrl)
  return JSON.parse(await response.text(), (_key, value: unknown) =>
    typeof value === 'string' ? edgeCoverUrl(value, origin) : value,
  )
}
