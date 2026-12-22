import { execFileSync } from 'node:child_process'
import { fileURLToPath, pathToFileURL } from 'node:url'

export function readAttempt(attempt) {
  const { GITHUB_REPOSITORY, GITHUB_RUN_ID } = process.env
  const path = `repos/${GITHUB_REPOSITORY}/actions/runs/${GITHUB_RUN_ID}/attempts/${attempt}`
  const api = (...args) => {
    const text = execFileSync('gh', ['api', ...args], { encoding: 'utf8', maxBuffer: 16 * 1024 ** 2 })
    try {
      return JSON.parse(text)
    } catch {
      throw new Error('Invalid JSON from GitHub API')
    }
  }
  const { run_started_at } = api(path)
  const pages = api(`${path}/jobs?per_page=100`, '--paginate', '--slurp')
  return { run_started_at, jobs: pages.flatMap((page) => page.jobs) }
}

function suiteStep(step) {
  return (
    step.started_at &&
    step.completed_at &&
    step.name !== 'Set up job' &&
    step.name !== 'Complete job' &&
    !step.name.startsWith('Post ')
  )
}

function span(steps) {
  const first = Math.min(...steps.map((step) => Date.parse(step.started_at)))
  const last = Math.max(...steps.map((step) => Date.parse(step.completed_at)))
  const seconds = (last - first) / 1000
  if (!Number.isFinite(seconds) || seconds < 0) throw new Error('No valid suite timing')
  return seconds
}

function selectAttempt(attempt, read) {
  for (; attempt >= 1; attempt--) {
    const { run_started_at, jobs } = read(attempt)
    const start = Date.parse(run_started_at)
    if (!Number.isFinite(start)) throw new Error(`Missing start time for attempt ${attempt}`)
    const work = jobs.filter(
      (job) => job.name !== 'budget' && job.conclusion !== 'skipped' && Date.parse(job.started_at) >= start,
    )
    if (!work.length) continue
    return { attempt, jobs: work }
  }
  throw new Error('No suite jobs found in this workflow run')
}

export function measureSuite(attempt, read = readAttempt) {
  const selected = selectAttempt(attempt, read)
  const timings = selected.jobs
    .map(({ name, steps }) => ({ name, steps: steps.filter(suiteStep) }))
    .filter((job) => job.steps.length)
  return {
    attempt: selected.attempt,
    seconds: span(timings.flatMap((job) => job.steps)),
    jobs: timings.map(({ name, steps }) => ({ name, seconds: span(steps) })),
  }
}

const TRANSFER_ACTIONS = [
  /^Run actions\/checkout@/,
  /^Run actions\/cache@/,
  /^Run actions\/cache\/restore@/,
  /^Run actions\/cache\/save@/,
  /^Run actions\/setup-[^@]+@/,
  /^Run actions\/upload-artifact@/,
  /^Run actions\/download-artifact@/,
  /^Run pnpm\/action-setup@/,
  /^Run astral-sh\/setup-uv@/,
]

function runnerInternal(name) {
  return name === 'Set up job' || name === 'Complete job' || name.startsWith('Post ')
}

function workStep(step) {
  return (
    step.started_at &&
    step.completed_at &&
    !runnerInternal(step.name) &&
    !TRANSFER_ACTIONS.some((pattern) => pattern.test(step.name))
  )
}

function jobParts(job) {
  const created = Date.parse(job.created_at)
  const started = Date.parse(job.started_at)
  const completed = Date.parse(job.completed_at)
  if (![created, started, completed].every(Number.isFinite)) {
    throw new Error(`Missing job timing for ${job.name}`)
  }
  const steps = job.steps ?? []
  const timed = steps.filter((step) => step.started_at && step.completed_at)
  if (!timed.length) throw new Error(`Missing step timing for ${job.name}`)
  let work = 0
  for (const step of timed) {
    if (!workStep(step)) continue
    const duration = (Date.parse(step.completed_at) - Date.parse(step.started_at)) / 1000
    if (!Number.isFinite(duration)) throw new Error(`Invalid step timing for ${job.name}`)
    work += duration
  }
  return {
    name: job.name,
    queue: (started - created) / 1000,
    runner: (completed - started) / 1000 - work,
    work,
  }
}

export function readGraph() {
  const file = fileURLToPath(new URL('../.github/workflows/ci.yml', import.meta.url))
  const json = execFileSync(
    'yq',
    ['-o=json', '.jobs | map_values({"name": .name, "needs": .needs})', file],
    { encoding: 'utf8' },
  )
  try {
    return JSON.parse(json)
  } catch {
    throw new Error('Invalid JSON from yq')
  }
}

const escapeRegExp = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

function namePattern(entry, id) {
  const raw = entry?.name ?? id
  const pattern = raw
    .split(/\$\{\{.*?\}\}/)
    .map(escapeRegExp)
    .join('.*')
  return new RegExp(`^${pattern}$`)
}

export function resolveJob(graph, name) {
  for (const [id, entry] of Object.entries(graph)) {
    if (namePattern(entry, id).test(name)) return id
  }
  throw new Error(`Job "${name}" matches no workflow job`)
}

function needsOf(graph, id) {
  const needs = graph[id]?.needs
  if (needs == null) return []
  return Array.isArray(needs) ? needs : [needs]
}

export function measureCriticalPath(attempt, graph, read = readAttempt) {
  const selected = selectAttempt(attempt, read)
  const jobs = selected.jobs.map((job) => ({ ...jobParts(job), id: resolveJob(graph, job.name) }))
  const byId = new Map()
  for (const job of jobs) {
    const current = byId.get(job.id)
    if (!current || job.work > current.work) byId.set(job.id, job)
  }
  const best = new Map()
  const compute = (id, stack) => {
    if (best.has(id)) return best.get(id)
    if (stack.has(id)) throw new Error(`Cycle in workflow graph at ${id}`)
    stack.add(id)
    let prefix = null
    for (const dep of needsOf(graph, id)) {
      const candidate = compute(dep, stack)
      if (!prefix || candidate.work > prefix.work) prefix = candidate
    }
    stack.delete(id)
    const own = byId.get(id)
    const chain = [...(prefix?.chain ?? [])]
    if (own) chain.push(own)
    const result = {
      chain,
      queue: (prefix?.queue ?? 0) + (own?.queue ?? 0),
      runner: (prefix?.runner ?? 0) + (own?.runner ?? 0),
      work: (prefix?.work ?? 0) + (own?.work ?? 0),
    }
    best.set(id, result)
    return result
  }
  let winner = { chain: [], queue: 0, runner: 0, work: 0 }
  for (const id of Object.keys(graph)) {
    const candidate = compute(id, new Set())
    const better =
      candidate.work > winner.work ||
      (candidate.work === winner.work && winner.chain.length === 0 && candidate.chain.length > 0)
    if (better) winner = candidate
  }
  const strip = ({ id, ...parts }) => parts
  return {
    attempt: selected.attempt,
    jobs: jobs.map(strip),
    path: winner.chain.map(strip),
    queue: winner.queue,
    runner: winner.runner,
    work: winner.work,
  }
}

export function report({ suite, path, budget, target }) {
  if (!(budget > 0)) throw new Error('Missing CI budget')
  if (!(target > 0)) throw new Error('Missing CI target')
  const names = path.path.map((job) => job.name).join(' → ')
  const failed = path.work > budget
  const lines = path.jobs.map(
    (job) => `${job.name}: queue ${job.queue}s, runner ${job.runner}s, work ${job.work}s`,
  )
  lines.push(
    `Critical path: ${names}: queue ${path.queue}s, runner ${path.runner}s, work ${path.work}s (budget ${budget}s)`,
  )
  lines.push(`End-to-end: ${suite.seconds}s (target ${target}s)`)
  if (!failed && suite.seconds > target) {
    lines.push(
      `::warning::CI took ${suite.seconds}s end-to-end, over the ${target}s target; the critical path work is ${path.work}s within the ${budget}s budget, so the time went to queue and runner.`,
    )
  }
  if (failed) {
    lines.push(
      `::error::Critical path ${names} took ${path.work}s of work, over the ${budget}s budget. Parallelize, cache, or move tests to a cheaper layer.`,
    )
  }
  return { lines, failed }
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  const attempt = Number(process.env.GITHUB_RUN_ATTEMPT)
  const budget = Number(process.env.BUDGET_SECONDS)
  const target = Number(process.env.TARGET_SECONDS)
  if (!(budget > 0)) throw new Error('Missing CI budget')
  if (!(target > 0)) throw new Error('Missing CI target')
  const cache = new Map()
  const read = (attemptNumber) => {
    if (!cache.has(attemptNumber)) cache.set(attemptNumber, readAttempt(attemptNumber))
    return cache.get(attemptNumber)
  }
  const suite = measureSuite(attempt, read)
  const path = measureCriticalPath(attempt, readGraph(), read)
  const { lines, failed } = report({ suite, path, budget, target })
  console.log(`Measuring attempt ${suite.attempt}`)
  for (const line of lines) console.log(line)
  if (failed) process.exitCode = 1
}
