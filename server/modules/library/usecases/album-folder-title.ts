import { normalizeMatchName } from '@tftt/airfin-core'

const EDITION_WORDS = ['同名', '专辑', '首张', '创作', '新歌', '精选', '最真', '杰作选', '珍藏', '典藏', '版']

const CHINESE_DIGITS = '零一二三四五六七八九'

export function namesAlbumLoosely(folderTitle: string, catalogTitle: string, artist: string): boolean {
  const folder = titleKey(folderTitle)
  const additions = [...EDITION_WORDS, titleKey(artist)]
  const extendedBy = (longer: string, shorter: string) =>
    (longer.startsWith(shorter) && madeOf(longer.slice(shorter.length), additions)) ||
    (longer.endsWith(shorter) && madeOf(longer.slice(0, longer.length - shorter.length), additions))
  return [catalogTitle, catalogTitle.split(/[:：]/)[0]!].some((title) => {
    const catalog = titleKey(title)
    return Boolean(folder && catalog) && (extendedBy(folder, catalog) || extendedBy(catalog, folder))
  })
}

function titleKey(title: string): string {
  return normalizeMatchName(title.replace(/[&＆]/g, ' and '))
    .replace(/[妳祢]/g, '你')
    .replace(/[零一二三四五六七八九]/g, (digit) => String(CHINESE_DIGITS.indexOf(digit)))
}

function madeOf(text: string, words: readonly string[]): boolean {
  const reached = [true]
  for (let end = 1; end <= text.length; end++)
    reached[end] = words.some((word) => reached[end - word.length] && text.startsWith(word, end - word.length))
  return reached[text.length] === true
}
