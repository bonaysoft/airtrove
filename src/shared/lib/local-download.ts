import { createDownload } from '@/shared/api/downloads'

export async function startLocalDownload(resourceRef: string) {
  const source = await createDownload({ resourceRef })
  openLocalDownload(source.href)
}

export function openLocalDownload(href: string) {
  const link = document.createElement('a')
  link.href = href
  link.referrerPolicy = 'no-referrer'
  document.body.append(link)
  link.click()
  link.remove()
}
