import ipaddr from 'ipaddr.js'

const LOCAL_NAMES = /(^|\.)(localhost|local|lan|home|internal|intranet|corp|private|home\.arpa)$/i
const RESOLVER = 'https://cloudflare-dns.com/dns-query'
const RESOLVE_TIMEOUT_MS = 5_000
const ADDRESS_RECORDS = { A: 1, AAAA: 28 } as const

export function namesLocalHost(url: URL): boolean {
  const host = hostOf(url)
  if (ipaddr.isValid(host)) return !isPublicAddress(host)
  return !host.includes('.') || LOCAL_NAMES.test(host)
}

// [spec: indexing/anynab/private-address-refused]
export async function resolvesToPublicAddress(url: URL): Promise<boolean> {
  if (namesLocalHost(url)) return false
  const host = hostOf(url)
  if (ipaddr.isValid(host)) return true
  const answers = await Promise.all(
    (Object.keys(ADDRESS_RECORDS) as (keyof typeof ADDRESS_RECORDS)[]).map((type) => resolve(host, type)),
  )
  const addresses = answers.flat()
  return addresses.length > 0 && addresses.every(isPublicAddress)
}

function isPublicAddress(address: string): boolean {
  return ipaddr.process(address).range() === 'unicast'
}

function hostOf(url: URL): string {
  return url.hostname.replace(/^\[(.*)\]$/, '$1').replace(/\.$/, '')
}

async function resolve(host: string, type: keyof typeof ADDRESS_RECORDS): Promise<string[]> {
  const url = new URL(RESOLVER)
  url.searchParams.set('name', host)
  url.searchParams.set('type', type)
  const response = await fetch(url, {
    headers: { accept: 'application/dns-json' },
    signal: AbortSignal.timeout(RESOLVE_TIMEOUT_MS),
  })
  if (!response.ok) throw new Error(`The address of ${host} could not be resolved: ${response.status}.`)
  const body = (await response.json()) as { Status?: number; Answer?: { type?: number; data?: string }[] }
  if (body.Status !== 0) return []
  return (body.Answer ?? []).flatMap((answer) =>
    answer.type === ADDRESS_RECORDS[type] && answer.data && ipaddr.isValid(answer.data) ? [answer.data] : [],
  )
}
