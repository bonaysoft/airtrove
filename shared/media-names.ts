import { normalizeMatchName } from '@tftt/airfin-core'

export { normalizeMatchName }

export function normalizeTitle(value: string): string {
  return value
    .normalize('NFKC')
    .split(/[^\p{L}\p{N}]+/gu)
    .map(normalizeMatchName)
    .filter(Boolean)
    .join(' ')
}

const LEADING_NAME_MARK = /^\s*[[(（【〔［]\s*\p{Script=Han}{1,4}\s*[\])）】〕］]\s*(?=\S)/u

export function withoutNationalityMark(name: string): string {
  return name.replace(LEADING_NAME_MARK, '')
}
