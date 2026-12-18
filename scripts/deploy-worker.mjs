import { spawnSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

export const SECRET_NAME = 'CRYPTO_SECRET'
export const MIN_SECRET_LENGTH = 32
export const PRODUCTION_BRANCH = 'main'

export const STREAM_BUFFER_BINDING = 'STREAM_BUFFER'
export const R2_NOT_ENABLED = /enable R2|\[code: 10042\]/i
const NO_SUCH_BUCKET = /bucket does not exist|\[code: 10006\]/i
const DEPLOY_REDIRECT = '.wrangler/deploy/config.json'

const NO_SUCH_WORKER = /does not exist on your account|script_not_found|\[code: 10007\]|Worker "[^"]+" not found/

// [spec: instance/deploy-makes-missing-secret]
export function needsInstanceSecret(secretNames) {
  return !secretNames.includes(SECRET_NAME)
}

export function isProductionDeploy(branch = process.env.WORKERS_CI_BRANCH) {
  return !branch || branch === PRODUCTION_BRANCH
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

function workerSecrets() {
  const result = wrangler(['secret', 'list', '--format', 'json'])
  const output = `${result.stdout ?? ''}${result.stderr ?? ''}`
  if (result.error) throw new Error(`Could not run wrangler: ${result.error.message}`)
  if (result.status !== 0) {
    if (NO_SUCH_WORKER.test(output)) return []
    throw new Error(
      `Could not list the Worker's secrets, so the instance secret is unknown; a Workers Builds token needs ` +
        `Workers Scripts (edit) for this. ${output.trim()}`,
    )
  }
  if (!result.stdout.trim()) throw new Error('wrangler secret list answered with nothing.')
  return parseJson(result.stdout, 'wrangler secret list').map((secret) => secret.name)
}

export function main(argv = process.argv.slice(2)) {
  placeStreamBuffer()
  if (!needsInstanceSecret(workerSecrets())) {
    console.log(`Instance secret: ${SECRET_NAME} is already set.`)
    return deploy({ argv })
  }
  if (!isProductionDeploy()) {
    console.log(`Instance secret: ${SECRET_NAME} is not set; only a production deploy makes one.`)
    return deploy({ argv })
  }
  console.log(`Instance secret: making ${SECRET_NAME}.`)
  return deploy({ value: validateSecret(generateSecret()), argv })
}

function deploy({ value, argv }) {
  const directory = value ? mkdtempSync(join(tmpdir(), 'airtrove-deploy-')) : undefined
  const secretsFile = directory ? join(directory, 'secrets.env') : undefined
  if (secretsFile) writeFileSync(secretsFile, `${SECRET_NAME}=${value}\n`, { mode: 0o600 })
  try {
    const deployed = wrangler(['deploy', ...(secretsFile ? ['--secrets-file', secretsFile] : []), ...argv], {
      stdio: 'inherit',
    })
    if (deployed.error) throw new Error(`Could not run wrangler: ${deployed.error.message}`)
    return deployed.status ?? 1
  } finally {
    if (directory) rmSync(directory, { recursive: true, force: true })
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    process.exit(main())
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error))
    process.exit(1)
  }
}
