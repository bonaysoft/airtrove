import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { pathToFileURL } from 'node:url'
import { generateUuidV7 } from '../server/kernel/domain/uuidv7'
import { type AirMetaKind, isCanonicalAirMetaId } from '../shared/media-key'

type Lookup = { kind: AirMetaKind; id: string }
type Cell = { table_name: string; field: string; rid: number; provider: string; value: string }
const external = 'jf_media_item_external_ids'
const columns = [
  [external, 'external_id'],
  ['jf_media_items', 'details'],
  ['downloads', 'resource_key', 'spec_json'],
  ['storage_unidentified_files', 'match_key'],
  ['subscriptions', 'source_key'],
  ['jobs', 'payload', 'dedupe_key'],
  ['inbox_messages', 'link', 'payload'],
  ['notification_channel_deliveries', 'payload'],
]
const kinds: Record<string, AirMetaKind> = {
  'airmeta-song': 'song',
  'airmeta-standalone-song': 'song',
  'airmeta-artist': 'artist',
  'airmeta-album': 'album',
  'airmeta-book': 'book',
  'airmeta-book-audiobook': 'book',
  'airmeta-author': 'author',
}

export const scans = columns.flatMap(([table, ...fields]) =>
  fields.map((field) => {
    const ids = table === external
    return `SELECT '${table}' table_name, '${field}' field, rowid rid, ${ids ? 'provider' : "''"} provider, ${field} value
    FROM ${table} WHERE ${ids ? "provider LIKE 'airmeta-%' AND " : ''}(${field} GLOB '*[am][mb]-????????-????-????-????-????????????*' OR ${field} GLOB '*ol-OL[0-9]*')`
  }),
)

type Reference = Lookup & { token?: string }

function references(cell: Cell): Reference[] {
  const { provider, value } = cell
  if (provider) {
    const track = provider === 'airmeta-album-track'
    const recording = track && value.includes('/recording/')
    const kind = track ? (recording ? 'song' : 'album') : kinds[provider]
    const id = recording ? value.split('/recording/')[1] : value.split('/')[0]
    if (!kind || !/^(?:mb-|am-|ol-)/.test(id)) throw new Error(`Unexpected legacy key in ${provider}`)
    return [{ kind, id }]
  }
  const refs: Reference[] = []
  if (cell.table_name === 'jf_media_items') {
    for (const author of JSON.parse(value).authorRefs ?? []) {
      if (/^(?:am-|ol-)/.test(author.id)) refs.push({ kind: 'author', id: author.id, token: JSON.stringify(author.id) })
    }
  }
  for (const match of value.matchAll(
    /(?:airmeta:(artist|album|song|book|author):|\/music\/(artist|album|song)s\/|\/books\/(?:(author)s\/)?)((?:mb-|am-)[a-f\d-]{36}|ol-OL\d+[WA])\b/gi,
  )) {
    const kind = (match[1] ?? match[2] ?? match[3] ?? 'book') as AirMetaKind
    refs.push({ kind, id: match[4], token: match[0] })
  }
  return refs
}
const quote = (value: string) => `'${value.replaceAll("'", "''")}'`
const key = ({ kind, id }: Lookup) => `${kind}:${id}`

export async function plan(cells: Cell[], resolve: (batch: Lookup[]) => Promise<{ id: string }[]>) {
  const changes = cells.map((cell) => ({ cell, refs: references(cell) })).filter((change) => change.refs.length)
  const unique = [...new Map(changes.flatMap(({ refs }) => refs.map((ref) => [key(ref), ref] as const))).values()]
  const ids = new Map<string, string>()
  for (let start = 0; start < unique.length; start += 50) {
    const batch = unique.slice(start, start + 50)
    const answers = await resolve(batch.map(({ kind, id }) => ({ kind, id })))
    if (answers.length !== batch.length) throw new Error('Incomplete AirMeta response')
    for (const [index, ref] of batch.entries()) {
      const id = answers[index]?.id
      if (!id || !isCanonicalAirMetaId(id)) throw new Error(`Unresolved ${key(ref)}`)
      ids.set(key(ref), id)
    }
  }
  const sql: string[] = []
  const rows: string[] = []
  for (const { cell, refs } of changes) {
    const { table_name, field, rid, provider, value } = cell
    if (provider) {
      const [ref] = refs
      const next = value.replace(ref.id, ids.get(key(ref))!)
      rows.push(`(${rid},${quote(provider)},${quote(value)},${quote(next)},'${generateUuidV7()}')`)
    } else {
      for (const ref of refs) {
        const token = ref.token ?? ref.id
        const old = quote(token)
        const next = quote(token.replace(ref.id, ids.get(key(ref))!))
        sql.push(
          `UPDATE ${table_name} SET ${field}=replace(${field},${old},${next}) WHERE rowid=${rid} AND instr(${field},${old})>0;`,
        )
      }
    }
  }
  if (rows.length) {
    sql.push(
      'CREATE TABLE amid_backfill (rid INTEGER PRIMARY KEY, provider TEXT, previous TEXT, amid TEXT, alias_id TEXT);',
    )
    for (let i = 0; i < rows.length; i += 200)
      sql.push(`INSERT INTO amid_backfill VALUES ${rows.slice(i, i + 200).join(',')};`)
    const match = 'x.rowid=b.rid AND x.provider=b.provider AND x.external_id=b.previous'
    sql.push(
      `INSERT INTO ${external} (id,item_id,provider,external_id,created_at,updated_at)
      SELECT b.alias_id,x.item_id,'legacy-' || x.provider,x.external_id,x.created_at,x.updated_at
      FROM ${external} x JOIN amid_backfill b ON ${match}
      WHERE x.deleted_at IS NULL AND x.provider <> 'airmeta-album-track';`,
      `UPDATE ${external} AS x SET external_id=b.amid,updated_at=unixepoch()*1000 FROM amid_backfill b WHERE ${match};`,
      'DROP TABLE amid_backfill;',
    )
  }
  return { sql: sql.join('\n'), identities: unique.length, cells: changes.length }
}

async function lookup(items: Lookup[]) {
  const origin = process.env.AIRMETA_ORIGIN ?? 'https://airmeta.tftt.cc'
  for (let attempt = 0; ; attempt++) {
    const res = await fetch(new URL('/api/lookup/identities', origin), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ items }),
      signal: AbortSignal.timeout(30000),
    })
    if (res.status === 200) return ((await res.json()) as { items: { id: string }[] }).items
    if (![202, 429, 503].includes(res.status) || attempt >= 8) throw new Error(`AirMeta HTTP ${res.status}`)
    await res.body?.cancel()
    await delay(Math.max(1, Number(res.headers.get('Retry-After')) || 2) * 1000)
  }
}

async function main() {
  const remote = process.argv.includes('--remote')
  if (remote === process.argv.includes('--local')) throw new Error('Choose --local or --remote')
  const run = (args: string[]) =>
    execFileSync(
      process.argv.includes('--realmroot') ? 'realmroot' : 'wrangler',
      [
        ...(process.argv.includes('--realmroot') ? ['exec', 'cloudflare', '--', 'wrangler'] : []),
        'd1',
        'execute',
        'DB',
        remote ? '--remote' : '--local',
        '--json',
        '--yes',
        ...args,
      ],
      {
        encoding: 'utf8',
        env: { ...process.env, PATH: resolve('node_modules/.bin') + ':' + process.env.PATH },
        maxBuffer: 64 * 1024 * 1024,
        stdio: ['ignore', 'pipe', 'inherit'],
      },
    )
  const scan = () =>
    (JSON.parse(run(['--command', scans.join(';')])) as { results: Cell[] }[]).flatMap((result) => result.results)
  const cells = scan()
  if (process.argv.includes('--inventory')) {
    console.log(`${cells.filter((cell) => references(cell).length).length} legacy cells`)
    return
  }
  const result = await plan(cells, lookup)
  console.log(`${result.identities} identities in ${result.cells} cells`)
  if (!result.sql || !process.argv.includes('--apply')) return
  const dir = mkdtempSync(join(tmpdir(), 'amid-'))
  try {
    const file = join(dir, 'backfill.sql')
    writeFileSync(file, result.sql, { mode: 0o600 })
    run(['--file', file])
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
  if (scan().some((cell) => references(cell).length)) throw new Error('Legacy references remain. Run again.')
  console.log('No legacy identities remain.')
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await main()
