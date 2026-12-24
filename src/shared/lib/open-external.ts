const EXTERNAL_ORIGINS = new Set([
  'https://www.themoviedb.org',
  'https://www.imdb.com',
  'https://musicbrainz.org',
  'https://openlibrary.org',
  'https://book.douban.com',
])

export function openExternal(url: string) {
  let address: URL
  try {
    address = new URL(url)
  } catch {
    return
  }

  if (!EXTERNAL_ORIGINS.has(address.origin)) {
    throw new Error(`Refused to open ${address.origin}: Airtrove only opens its known metadata sites.`)
  }

  const link = document.createElement('a')
  link.href = address.href
  link.target = '_blank'
  link.rel = 'noopener noreferrer'
  link.click()
}
