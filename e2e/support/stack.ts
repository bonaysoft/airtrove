import { type ChildProcess, spawn } from 'node:child_process'
import { appendFileSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createServer, type Server } from 'node:net'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { readD1Migrations } from '@cloudflare/vitest-pool-workers'
import { getPlatformProxy } from 'wrangler'
import { FAKE_RULES_KEY } from '../../scripts/fake-cloud/cloud'
import { type HeldPort, holdPort } from './held-port'

const E2E_CRYPTO_SECRET = 'e2e-instance-secret-at-least-32-characters'

export const STACK_HEALTH_TIMEOUT_MS = 60_000

const stacksToStopOnExit = new Map<string, { pid: number | undefined }>()

function registerStack(dir: string) {
  stacksToStopOnExit.set(dir, { pid: undefined })
}

function setStackPid(dir: string, pid: number | undefined) {
  const entry = stacksToStopOnExit.get(dir)
  if (entry) entry.pid = pid
}

function unregisterStack(dir: string) {
  stacksToStopOnExit.delete(dir)
}

function stopProcessGroup(pid: number | undefined) {
  if (pid === undefined) return
  try {
    process.kill(-pid, 'SIGKILL')
  } catch {
    return
  }
}

process.on('exit', () => {
  for (const [dir, { pid }] of stacksToStopOnExit) {
    stopProcessGroup(pid)
    rmSync(dir, { recursive: true, force: true })
  }
})

export interface Stack {
  origin: string
  outside: HeldPort
  outsideOrigin: string
  cloud: HeldPort
  persist: string
  dir: string
  stop: () => Promise<void>
}

interface PortReservation {
  appPort: number
  inspectorPort: number
  release: () => Promise<void>
}

export async function startStack(parallelIndex: number): Promise<Stack> {
  const dir = mkdtempSync(join(tmpdir(), 'e2e-'))
  registerStack(dir)
  const persist = join(dir, 'state')
  const [outside, cloud] = [await holdPort(), await holdPort()]
  // workaround: https://github.com/bonaysoft/airtrove/issues/1036
  const reservation = await reservePorts(parallelIndex)
  const { appPort, inspectorPort } = reservation
  const origin = `http://localhost:${appPort}`
  // workaround: https://github.com/bonaysoft/airtrove/issues/355
  const outsideOrigin = `http://127.0.0.1:${outside.port}`
  const envFile = join(dir, '.env')
  writeFileSync(
    envFile,
    Object.entries({
      PUBLIC_APP_ORIGIN: origin,
      CRYPTO_SECRET: E2E_CRYPTO_SECRET,
      AIRMETA_ORIGIN: outsideOrigin,
      AIRMETA_LISTING_CACHE: 'off',
      RELEASES_API_URL: `${outsideOrigin}/releases/latest`,
      CLOUD_ORIGIN: `http://localhost:${cloud.port}`,
      LICENSE_RULES_KEY: FAKE_RULES_KEY.public,
    })
      .map(([name, value]) => `${name}=${value}\n`)
      .join(''),
  )
  let server: ChildProcess | undefined
  const stop = async () => {
    if (server) await terminate(server)
    await reservation.release()
    await Promise.all([outside.close(), cloud.close()])
    unregisterStack(dir)
    keepEvidence(dir, appPort)
    rmSync(dir, { recursive: true, force: true })
  }
  try {
    await prepareDatabase(persist)
    const wranglerLog = join(dir, 'wrangler.log')
    const wranglerOutput = join(dir, 'wrangler.out')
    const log: string[] = []
    await reservation.release()
    server = spawn(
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
        String(inspectorPort),
        '--persist-to',
        persist,
        '--show-interactive-dev-session=false',
        '--log-level',
        'info',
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
    setStackPid(dir, server.pid)
    const keep = (chunk: Buffer) => {
      appendFileSync(wranglerOutput, chunk)
      log.push(chunk.toString())
      if (log.length > 200) log.shift()
    }
    server.stdout?.on('data', keep)
    server.stderr?.on('data', keep)
    await waitForHealth(origin, appPort, server, log)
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

async function waitForHealth(origin: string, appPort: number, server: ChildProcess, log: string[]) {
  const deadline = Date.now() + STACK_HEALTH_TIMEOUT_MS
  while (Date.now() < deadline) {
    const output = stripAnsi(log.join(''))
    if (/address already in use/i.test(output)) {
      throw new Error(`E2E port ${appPort} is in use by another process:\n${output}`)
    }
    if (server.exitCode !== null) throw new Error(`wrangler dev exited with ${server.exitCode}:\n${output}`)
    if (output.includes(`Ready on http://127.0.0.1:${appPort}`)) {
      const healthy = await fetch(`${origin}/api/health`).then(
        (response) => response.ok,
        () => false,
      )
      if (healthy) return
    }
    await new Promise((done) => setTimeout(done, 200))
  }
  throw new Error(`The app at ${origin} did not become healthy:\n${stripAnsi(log.join(''))}`)
}

function stripAnsi(text: string): string {
  return text.replace(new RegExp(`${String.fromCharCode(0x1b)}\\[[0-9;]*m`, 'g'), '')
}

async function terminate(child: ChildProcess) {
  if (child.exitCode !== null || child.pid === undefined) return
  const exited = new Promise((done) => child.once('exit', done))
  process.kill(-child.pid, 'SIGTERM')
  const timer = setTimeout(() => child.pid && process.kill(-child.pid, 'SIGKILL'), 5_000)
  await exited
  clearTimeout(timer)
}

// workaround: https://github.com/bonaysoft/airtrove/issues/377
const PORTS_BELOW_EPHEMERAL_RANGES = { from: 20_000, to: 32_000 }
const PORTS_PER_WORKER = 100
const MAX_WORKERS = 12
const SUITE_SPAN = MAX_WORKERS * PORTS_PER_WORKER
const SUITE_SLOTS = Math.floor((PORTS_BELOW_EPHEMERAL_RANGES.to - PORTS_BELOW_EPHEMERAL_RANGES.from) / SUITE_SPAN)

async function reservePorts(parallelIndex: number): Promise<PortReservation> {
  if (!Number.isInteger(parallelIndex) || parallelIndex < 0 || parallelIndex >= MAX_WORKERS)
    throw new Error(`Playwright worker ${parallelIndex} has no E2E port range: the ranges hold ${MAX_WORKERS} workers.`)
  const offset = parallelIndex * PORTS_PER_WORKER
  const start = suiteBase()
  for (let attempt = 0; attempt < SUITE_SLOTS; attempt++) {
    const slot = (start + attempt) % SUITE_SLOTS
    const appPort = PORTS_BELOW_EPHEMERAL_RANGES.from + slot * SUITE_SPAN + offset
    const inspectorPort = appPort + 1
    const appServer = await tryListen(appPort)
    if (appServer === null) continue
    const inspectorServer = await tryListen(inspectorPort)
    if (inspectorServer === null) {
      await closeServer(appServer)
      continue
    }
    let released = false
    return {
      appPort,
      inspectorPort,
      release: async () => {
        if (released) return
        released = true
        await Promise.all([closeServer(appServer), closeServer(inspectorServer)])
      },
    }
  }
  throw new Error(
    `No free E2E port for Playwright worker ${parallelIndex}: every one of the ${SUITE_SLOTS} suite ranges is in use by another process.`,
  )
}

function suiteBase(): number {
  let hash = 0
  const path = resolve('.')
  for (let index = 0; index < path.length; index++) hash = (hash * 31 + path.charCodeAt(index)) >>> 0
  return hash % SUITE_SLOTS
}

function tryListen(port: number): Promise<Server | null> {
  return new Promise((done) => {
    const server = createServer()
    const onError = () => done(null)
    server.once('error', onError)
    server.listen(port, '127.0.0.1', () => {
      server.removeListener('error', onError)
      done(server)
    })
  })
}

function closeServer(server: Server): Promise<void> {
  return new Promise((done) => {
    try {
      server.close(() => done())
    } catch {
      done()
    }
  })
}
