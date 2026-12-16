import { type ChildProcess, spawn } from 'node:child_process'
import { appendFileSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { readD1Migrations } from '@cloudflare/vitest-pool-workers'
import { getPlatformProxy } from 'wrangler'
import { FAKE_RULES_KEY } from '../../scripts/fake-cloud/cloud'
import { type HeldPort, holdPort } from './held-port'

const E2E_CRYPTO_SECRET = 'e2e-instance-secret-at-least-32-characters'

export interface Stack {
  origin: string
  outside: HeldPort
  outsideOrigin: string
  cloud: HeldPort
  persist: string
  dir: string
  stop: () => Promise<void>
}

export async function startStack(): Promise<Stack> {
  const dir = mkdtempSync(join(tmpdir(), 'e2e-'))
  const persist = join(dir, 'state')
  const appPort = await availablePort()
  const [outside, cloud] = [await holdPort(), await holdPort()]
  const origin = `http://localhost:${appPort}`
  const outsideOrigin = `http://outside.localtest.me:${outside.port}`
  const envFile = join(dir, '.env')
  writeFileSync(
    envFile,
    Object.entries({
      PUBLIC_APP_ORIGIN: origin,
      CRYPTO_SECRET: E2E_CRYPTO_SECRET,
      AIRMETA_ORIGIN: outsideOrigin,
      MUSIC_INDEX_URL: `http://127.0.0.1:${outside.port}`,
      MUSIC_INDEX_KEY: 'music-index-fixture',
      AIRMETA_LISTING_CACHE: 'off',
      CLOUD_ORIGIN: `http://localhost:${cloud.port}`,
      LICENSE_RULES_KEY: FAKE_RULES_KEY.public,
    })
      .map(([name, value]) => `${name}=${value}\n`)
      .join(''),
  )
  await prepareDatabase(persist)
  const wranglerLog = join(dir, 'wrangler.log')
  const wranglerOutput = join(dir, 'wrangler.out')
  const log: string[] = []
  const server = spawn(
    resolve('node_modules/.bin/wrangler'),
    [
      'dev',
      '--config',
      resolve('dist/airtrove/wrangler.json'),
      '--env-file',
      envFile,
      '--ip',
      '127.0.0.1',
      '--port',
      String(appPort),
      '--inspector-port',
      String(await availablePort()),
      '--persist-to',
      persist,
      '--show-interactive-dev-session=false',
      '--log-level',
      'warn',
    ],
    {
      detached: true,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: {
        ...process.env,
        CI: 'true',
        WRANGLER_LOG_PATH: wranglerLog,
        WRANGLER_REGISTRY_PATH: join(dir, 'registry'),
      },
    },
  )
  const keep = (chunk: Buffer) => {
    appendFileSync(wranglerOutput, chunk)
    log.push(chunk.toString())
    if (log.length > 200) log.shift()
  }
  server.stdout?.on('data', keep)
  server.stderr?.on('data', keep)
  const stop = async () => {
    await terminate(server)
    await Promise.all([outside.close(), cloud.close()])
    keepEvidence(dir, appPort)
    rmSync(dir, { recursive: true, force: true })
  }
  try {
    await waitForHealth(origin, server, log)
  } catch (error) {
    await stop()
    throw error
  }
  return { origin, outside, outsideOrigin, cloud, persist, dir, stop }
}

async function prepareDatabase(persist: string) {
  const migrations = await readD1Migrations(resolve('migrations'))
  const proxy = await getPlatformProxy<{ DB: D1Database }>({
    configPath: resolve('wrangler.toml'),
    persist: { path: join(persist, 'v3') },
    envFiles: [],
    remoteBindings: false,
  })
  try {
    const db = proxy.env.DB
    await db
      .prepare(
        'CREATE TABLE IF NOT EXISTS d1_migrations (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT UNIQUE, applied_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP NOT NULL)',
      )
      .run()
    for (const migration of migrations) {
      await db.batch([
        ...migration.queries.map((query) => db.prepare(query)),
        db.prepare('INSERT INTO d1_migrations (name) VALUES (?)').bind(migration.name),
      ])
    }
    await db
      .prepare(
        "INSERT INTO site_settings (key, value, created_at, updated_at) VALUES ('music_auto_tagging', 'true', 0, 0)",
      )
      .run()
  } finally {
    await proxy.dispose()
  }
}

function keepEvidence(dir: string, appPort: number) {
  mkdirSync(resolve('test-results'), { recursive: true })
  for (const file of ['wrangler.log', 'wrangler.out']) {
    const kept = join(dir, file)
    if (existsSync(kept)) copyFileSync(kept, resolve('test-results', `${appPort}-${file}`))
  }
}

async function waitForHealth(origin: string, server: ChildProcess, log: string[]) {
  const deadline = Date.now() + 60_000
  while (Date.now() < deadline) {
    if (server.exitCode !== null) throw new Error(`wrangler dev exited with ${server.exitCode}:\n${log.join('')}`)
    const healthy = await fetch(`${origin}/api/health`).then(
      (response) => response.ok,
      () => false,
    )
    if (healthy) return
    await new Promise((done) => setTimeout(done, 200))
  }
  throw new Error(`The app at ${origin} did not become healthy:\n${log.join('')}`)
}

async function terminate(child: ChildProcess) {
  if (child.exitCode !== null || child.pid === undefined) return
  const exited = new Promise((done) => child.once('exit', done))
  process.kill(-child.pid, 'SIGTERM')
  const timer = setTimeout(() => child.pid && process.kill(-child.pid, 'SIGKILL'), 5_000)
  await exited
  clearTimeout(timer)
}

const PORTS_BELOW_EPHEMERAL_RANGES = { from: 20_000, to: 32_000 }

async function availablePort(): Promise<number> {
  const { from, to } = PORTS_BELOW_EPHEMERAL_RANGES
  for (let attempt = 0; attempt < 50; attempt++) {
    const port = from + Math.floor(Math.random() * (to - from))
    if (await canBind(port)) return port
  }
  throw new Error('Could not allocate an E2E port.')
}

function canBind(port: number): Promise<boolean> {
  return new Promise((done) => {
    const server = createServer()
    server.once('error', () => done(false))
    server.listen(port, '127.0.0.1', () => server.close(() => done(true)))
  })
}
