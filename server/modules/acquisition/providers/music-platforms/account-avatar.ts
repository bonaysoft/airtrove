export function accountAvatar(value: unknown, domains: readonly string[]): string | null {
  if (typeof value !== 'string' || value.length > 2048) return null
  const url = URL.parse(value.startsWith('//') ? `https:${value}` : value)
  if (
    !url ||
    (url.protocol !== 'https:' && url.protocol !== 'http:') ||
    url.username ||
    url.password ||
    url.port ||
    !domains.some((domain) => url.hostname === domain || url.hostname.endsWith(`.${domain}`))
  ) {
    return null
  }
  url.protocol = 'https:'
  return url.href
}
