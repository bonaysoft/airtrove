import { execFileSync, spawnSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

export const SECRET_NAME = 'CRYPTO_SECRET'
export const LEGACY_SECRET_NAME = 'INSTANCE_SECRET'
export const MIN_SECRET_LENGTH = 32
export const STORED_KEY = 'instance_secret'
export const PRODUCTION_BRANCH = 'main'

export const STREAM_BUFFER_BINDING = 'STREAM_BUFFER'
export const R2_NOT_ENABLED = /enable R2|\[code: 10042\]/i
const NO_SUCH_BUCKET = /bucket does not exist|\[code: 10006\]/i
const DEPLOY_REDIRECT = '.wrangler/deploy/config.json'

const NO_SUCH_WORKER = /does not exist on your account|script_not_found|\[code: 10007\]|Worker "[^"]+" not found/

// [spec: instance/first-deploy-makes-secret] [spec: instance/deploy-keeps-members-signed-in]
export function decideInstanceSecret({ stored, secretNames, workerExists, hasMembers }) {
  if (secretNames.includes(SECRET_NAME)) return { action: 'keep' }
  if (secretNames.includes(LEGACY_SECRET_NAME)) return { action: 'legacy-name' }
  if (stored) return { action: 'adopt', value: stored }
  if (!workerExists || !hasMembers) return { action: 'generate', value: undefined }
  return { action: 'unknown' }
}

export function isProductionDeploy(branch = process.env.WORKERS_CI_BRANCH) {
  return !branch || branch === PRODUCTION_BRANCH
}

function refuseUnknown() {
  throw new Error(
    `The Worker carries no ${SECRET_NAME}, D1 keeps no copy of it, and D1 already has members. Set it with ` +
      `"wrangler secret put ${SECRET_NAME}" to the value you kept; a new one signs everyone out and makes stored ` +
      'credentials unreadable.',
  )
}

export function streamBufferNotice() {
  return (
    `R2 is not enabled on this Cloudflare account, so the Worker is published without ${STREAM_BUFFER_BINDING} and a ` +
    'download plays once it is stored. Enable R2 in the Cloudflare dashboard and deploy again to play downloads while ' +
    'they download.'
  )
}

export function streamBufferBucket(config) {
  return (config.r2_buckets ?? []).find((bucket) => bucket.binding === STREAM_BUFFER_BINDING)?.bucket_name
}

export function bucketPresence({ ok, output }) {
  if (ok) return true
  if (R2_NOT_ENABLED.test(output) || NO_SUCH_BUCKET.test(output)) return false
  throw new Error(`Could not tell whether the R2 bucket exists. ${output.trim()}`)
}

export function withoutStreamBuffer(config) {
  const buckets = (config.r2_buckets ?? []).filter((bucket) => bucket.binding !== STREAM_BUFFER_BINDING)
  const { r2_buckets: _, ...rest } = config
  return buckets.length ? { ...rest, r2_buckets: buckets } : rest
}

function deployConfigPath() {
  const redirect = JSON.parse(readFileSync(DEPLOY_REDIRECT, 'utf8'))
  return resolve(dirname(DEPLOY_REDIRECT), redirect.configPath)
}

function placeStreamBuffer() {
  const path = deployConfigPath()
  const config = JSON.parse(readFileSync(path, 'utf8'))
  const bucket = streamBufferBucket(config)
  if (!bucket) return
  const result = wrangler(['r2', 'bucket', 'info', bucket])
  if (result.error) throw new Error(`Could not run wrangler: ${result.error.message}`)
  if (bucketPresence({ ok: result.status === 0, output: `${result.stdout ?? ''}${result.stderr ?? ''}` })) {
    console.log(`Stream buffer: bound to the R2 bucket ${bucket}.`)
    return
  }
  writeFileSync(path, JSON.stringify(withoutStreamBuffer(config)))
  console.log(`Stream buffer: ${streamBufferNotice()}`)
}

export function generateSecret() {
  return randomBytes(32).toString('hex')
}

export function validateSecret(secret) {
  if (typeof secret !== 'string' || !secret) throw new Error('The instance secret is missing.')
  if (secret !== secret.trim()) throw new Error('The instance secret has whitespace at its ends.')
  if (secret.length < MIN_SECRET_LENGTH) {
    throw new Error(`The instance secret must be at least ${MIN_SECRET_LENGTH} characters.`)
  }
  return secret
}

function parseJson(text, source) {
  const starts = [text.indexOf('['), text.indexOf('{')].filter((index) => index >= 0)
  const body = starts.length ? text.slice(Math.min(...starts)) : text
  try {
    return JSON.parse(body)
  } catch {
    throw new Error(`${source} did not answer with JSON: ${text.slice(0, 200).trim()}`)
  }
}

export function withHiddenBanner() {
  return { ...process.env, WRANGLER_HIDE_BANNER: 'true' }
}

function wrangler(args, options = {}) {
  return spawnSync('wrangler', args, { encoding: 'utf8', env: withHiddenBanner(), ...options })
}

function query(sql) {
  let output
  try {
    output = execFileSync('wrangler', ['d1', 'execute', 'DB', '--remote', '--yes', '--json', '--command', sql], {
      encoding: 'utf8',
      env: withHiddenBanner(),
      stdio: ['ignore', 'pipe', 'inherit'],
    })
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error)
    throw new Error(`Could not query D1 to place the instance secret: ${detail}`)
  }
  const results = parseJson(output, 'D1')
  if (!Array.isArray(results) || results.some((result) => result?.success === false || !Array.isArray(result?.results))) {
    throw new Error(`D1 did not run: ${sql}`)
  }
  return results.flatMap((result) => result.results)
}

function storedSecret() {
  const [row] = query(
    `SELECT value FROM site_settings WHERE key = '${STORED_KEY}' AND deleted_at IS NULL ORDER BY updated_at DESC LIMIT 1`,
  )
  if (!row) return undefined
  const value = parseJson(row.value, 'The instance secret D1 keeps')
  if (typeof value !== 'string' || !value) {
    throw new Error(`The ${STORED_KEY} row in D1 holds no secret. Delete it and deploy again.`)
  }
  return value
}

function hasMembers() {
  const [row] = query('SELECT EXISTS (SELECT 1 FROM users) AS present')
  return Boolean(row?.present)
}

function workerSecrets() {
  const result = wrangler(['secret', 'list', '--format', 'json'])
  const output = `${result.stdout ?? ''}${result.stderr ?? ''}`
  if (result.error) throw new Error(`Could not run wrangler: ${result.error.message}`)
  if (result.status !== 0) {
    if (NO_SUCH_WORKER.test(output)) return { names: [], workerExists: false }
    throw new Error(
      `Could not list the Worker's secrets, so the instance secret is unknown; a Workers Builds token needs ` +
        `Workers Scripts (edit) for this. ${output.trim()}`,
    )
  }
  if (!result.stdout.trim()) throw new Error('wrangler secret list answered with nothing.')
  return {
    names: parseJson(result.stdout, 'wrangler secret list').map((secret) => secret.name),
    workerExists: true,
  }
}

function removeStoredSecret() {
  query(`DELETE FROM site_settings WHERE key = '${STORED_KEY}'`)
}

function announce(decision) {
  if (decision.action === 'adopt') {
    console.log(`Instance secret: the copy D1 keeps becomes the Worker secret ${SECRET_NAME}.`)
  } else if (decision.action === 'generate') {
    console.log(`Instance secret: making one as ${SECRET_NAME}. Keep a copy: a Worker secret cannot be read back.`)
  } else {
    console.log(`Instance secret: ${SECRET_NAME} is already set.`)
  }
}

export function main(argv = process.argv.slice(2)) {
  placeStreamBuffer()
  const stored = storedSecret()
  const { names, workerExists } = workerSecrets()
  const decision = decideInstanceSecret({ stored, secretNames: names, workerExists, hasMembers: hasMembers() })
  if (decision.action === 'legacy-name') {
    throw new Error(
      `The Worker keeps its instance secret under ${LEGACY_SECRET_NAME}, which nothing reads any more, and a Worker ` +
        `secret cannot be read back to be set again under ${SECRET_NAME}. Set ${SECRET_NAME} with ` +
        `"wrangler secret put ${SECRET_NAME}" to the value you kept, or delete ${LEGACY_SECRET_NAME} and deploy ` +
        'again to make a new one, which signs everyone out and makes stored credentials unreadable.',
    )
  }
  if (decision.action === 'unknown') {
    if (isProductionDeploy()) refuseUnknown()
    console.log(`Instance secret: ${SECRET_NAME} is not visible from here; this build leaves it untouched.`)
    return deploy({ argv })
  }
  const value = decision.action === 'keep' ? undefined : validateSecret(decision.value ?? generateSecret())
  announce(decision)
  return deploy({ value, stored, argv })
}

function deploy({ value, stored = undefined, argv }) {
  const directory = value ? mkdtempSync(join(tmpdir(), 'airtrove-deploy-')) : undefined
  const secretsFile = directory ? join(directory, 'secrets.env') : undefined
  if (secretsFile) writeFileSync(secretsFile, `${SECRET_NAME}=${value}\n`, { mode: 0o600 })
  try {
    const deployed = wrangler(['deploy', ...(secretsFile ? ['--secrets-file', secretsFile] : []), ...argv], {
      stdio: 'inherit',
    })
    if (deployed.error) throw new Error(`Could not run wrangler: ${deployed.error.message}`)
    if (deployed.status !== 0) return deployed.status ?? 1
  } finally {
    if (directory) rmSync(directory, { recursive: true, force: true })
  }
  const published = !argv.includes('--dry-run') && isProductionDeploy()
  if (published && stored !== undefined) {
    removeStoredSecret()
    console.log(`Instance secret: removed the copy D1 kept under ${STORED_KEY}.`)
  }
  return 0
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    process.exit(main())
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error))
    process.exit(1)
  }
}
