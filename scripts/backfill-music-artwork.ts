import { execFileSync } from 'node:child_process'
import { parseArgs } from 'node:util'
import type { SQLWrapper } from 'drizzle-orm'
import { SQLiteSyncDialect } from 'drizzle-orm/sqlite-core'
import { createDb } from '../server/db/client'
import { MetadataBusyError } from '../server/kernel/errors'
import { createAirMetaArtworkCheck } from '../server/modules/metadata/gateways/airmeta-artwork'
import { AIRMETA_ORIGIN } from '../server/modules/metadata/gateways/airmeta-transport'
import type { DueMusicArtwork } from '../server/modules/library/ports'
import { artworkWrites } from '../server/modules/library/repos/music-artwork'
import { dueMusicArtwork } from '../server/modules/shelf/repos/album-covers'
import { ARTWORK_BATCH_LIMIT, checkArtwork } from '../server/modules/shelf/usecases/album-covers'

const { values: args } = parseArgs({
  options: {
    remote: { type: 'boolean' },
    local: { type: 'boolean' },
    apply: { type: 'boolean' },
    'persist-to': { type: 'string' },
    batches: { type: 'string', default: '1' },
  },
})
const batches = Number(args.batches)
const store = args['persist-to']
if (!!args.remote === !!args.local || !!args.local !== !!store || !Number.isSafeInteger(batches) || batches < 1)
  throw new Error('Usage: pnpm artwork:backfill (--local --persist-to DIR | --remote) [--apply] [--batches N]')

const db = createDb({ DB: {} as D1Database })
const dialect = new SQLiteSyncDialect()
function compile(query: SQLWrapper) {
  const { sql, params } = dialect.sqlToQuery(query.getSQL().inlineParams())
  if (params.length) throw new Error('Unbound SQL parameters')
  return sql
}
function execute(sql: string) {
  const command = [
    'wrangler',
    'd1',
    'execute',
    'DB',
    ...(store ? ['--local', '--persist-to', store] : ['--remote']),
    '--json',
    '--yes',
    '--command',
    sql,
  ]
  const stdout = execFileSync(
    args.remote ? 'realmroot' : 'pnpm',
    args.remote ? ['exec', 'cloudflare', '--', ...command] : command,
    { encoding: 'utf8' },
  )
  const results = JSON.parse(stdout) as { success: boolean; results: unknown[] }[]
  if (!results.length || results.some((result) => !result.success)) throw new Error('D1 command failed')
  return results
}
const origin = args.remote ? AIRMETA_ORIGIN : process.env.AIRMETA_ORIGIN
if (!args.remote && args.apply && (!origin || !['localhost', '127.0.0.1', '[::1]'].includes(new URL(origin).hostname)))
  throw new Error('Local writes require AIRMETA_ORIGIN pointing to a local fixture')
const check = createAirMetaArtworkCheck({ origin: origin ?? AIRMETA_ORIGIN, fetch })
const start = Date.now()
const due = compile(dueMusicArtwork(db, start, ARTWORK_BATCH_LIMIT, true))
const summary = { apply: !!args.apply, verified: 0, missing: 0, unavailable: 0, changed: 0 }
function remaining() {
  const all = compile(dueMusicArtwork(db, start, -1, true))
  return execute(`select kind,count(*) as due from (${all}) group by kind`)[0]!.results
}
console.log({ due: remaining(), maxItems: batches * ARTWORK_BATCH_LIMIT, apply: summary.apply })
for (let batch = 1; args.apply && batch <= batches; batch++) {
  const [cooldown, rows] = execute(
    `select value from site_settings where key='metadata_busy_until' and deleted_at is null;${due}`,
  )
  const until = Number((cooldown!.results[0] as { value: string } | undefined)?.value)
  if (until > Date.now()) throw new Error(`AirMeta paused until ${new Date(until).toISOString()}`)
  const items = rows!.results as DueMusicArtwork[]
  if (!items.length) break
  const writes: string[] = []
  let resumeAt = 0
  for (const item of items) {
    const now = Date.now()
    try {
      const { result, nextCheckAt } = await checkArtwork(check, item, now)
      const { poster, state } = artworkWrites(db, item, result, now, nextCheckAt, true)
      writes.push(compile(state))
      if (poster) {
        writes.push(compile(poster))
        summary.changed++
      }
      summary[result.status]++
    } catch (error) {
      if (!(error instanceof MetadataBusyError)) throw error
      resumeAt = Date.now() + error.retryAfterSeconds * 1000
      break
    }
  }
  if (writes.length) execute(writes.join(';'))
  console.log({ batch, ...summary })
  if (resumeAt) throw new Error(`AirMeta busy. Resume after ${new Date(resumeAt).toISOString()}`)
  if (items.length < ARTWORK_BATCH_LIMIT) break
}
if (args.apply) console.log({ remaining: remaining() })
