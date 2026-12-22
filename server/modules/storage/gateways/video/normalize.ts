export function normalizeLanguage(value: string): string {
  return /^[A-Za-z]{2,3}(-[A-Za-z0-9]{1,8})*$/u.test(value) ? value : 'und'
}

export function normalizeTitle(value: string | null): string | null {
  if (value === null) return null
  const cleaned = value.replace(/\p{Cc}/gu, '').trim()
  if (!cleaned) return null
  const characters = [...cleaned]
  return characters.length > 200 ? characters.slice(0, 200).join('') : cleaned
}
