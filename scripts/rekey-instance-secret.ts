import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { decryptConnectorPayload, encryptConnectorPayload } from '../server/modules/platform/domain/connector-credentials'
import { deriveSecret, validateInstanceSecret } from '../server/modules/platform/domain/instance-secret'

const SEALED_COLUMNS = [
  ['connectors', 'credentials_encrypted'],
  ['connector_login_attempts', 'state_encrypted'],
  ['storages', 'credentials_encrypted'],
  ['site_settings', 'value_encrypted'],
  ['metadata_sources', 'credentials_encrypted'],
  ['notification_channels', 'secrets_encrypted'],
  ['downloaders', 'credentials_encrypted'],
  ['indexers', 'credentials_encrypted'],
] as const

const target = process.argv.includes('--remote') ? '--remote' : process.argv.includes('--local') ? '--local' : null
if (!target) fail('Pass --remote (production D1) or --local.')
const persistIndex = process.argv.indexOf('--persist-to')
const location = [target as string, ...(persistIndex > 0 ? ['--persist-to', process.argv[persistIndex + 1]] : [])]

const oldSecret = process.env.OLD_CONNECTOR_CREDENTIALS_SECRET?.trim()
if (!oldSecret) fail('Set OLD_CONNECTOR_CREDENTIALS_SECRET to the secret the values are sealed with now.')

const statements: string[] = []
const instanceSecret = process.env.CRYPTO_SECRET?.trim()
if (!instanceSecret) fail('Set CRYPTO_SECRET to the Worker secret the instance uses.')
validateInstanceSecret(instanceSecret)
const newSecret = await deriveSecret(instanceSecret, 'connector-credentials')

let resealed = 0
for (const [table, column] of SEALED_COLUMNS) {
  const rows = wrangler<{ rid: number; sealed: string }>([
    `SELECT rowid AS rid, ${column} AS sealed FROM ${table} WHERE ${column} IS NOT NULL`,
  ])
  for (const row of rows) {
    let value: unknown
    try {
      value = await decryptConnectorPayload(oldSecret as string, row.sealed)
    } catch {
      fail(`${table}.${column} row ${row.rid} does not open with OLD_CONNECTOR_CREDENTIALS_SECRET; nothing was changed.`)
    }
    const next = await encryptConnectorPayload(newSecret, value)
    statements.push(
      `UPDATE ${table} SET ${column} = ${quote(next)} WHERE rowid = ${row.rid} AND ${column} = ${quote(row.sealed)};`,
    )
    resealed += 1
  }
}

if (statements.length === 0) {
  console.log('Nothing is sealed yet; there is nothing to move.')
  process.exit(0)
}
const directory = mkdtempSync(join(tmpdir(), 'rekey-'))
try {
  const file = join(directory, 'rekey.sql')
  writeFileSync(file, statements.join('\n'), { mode: 0o600 })
  wrangler([], file)
} finally {
  rmSync(directory, { recursive: true, force: true })
}
console.log(`Sealed ${resealed} values again with the secret derived from the instance secret.`)

function wrangler<T>(command: string[], file?: string): T[] {
  const args = ['exec', 'wrangler', 'd1', 'execute', 'DB', ...location, '--json']
  args.push(...(file ? ['--file', file] : ['--command', command[0]]))
  const output = execFileSync('pnpm', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'] })
  return parseJson<Array<{ results: T[] }>>(output, 'wrangler d1 execute').flatMap((result) => result.results ?? [])
}

function parseJson<T>(text: string, source: string): T {
  try {
    return JSON.parse(text) as T
  } catch {
    fail(`${source} did not answer with JSON.`)
  }
}

function quote(value: string): string {
  return `'${value.replaceAll("'", "''")}'`
}

function fail(message: string): never {
  console.error(message)
  process.exit(1)
}
