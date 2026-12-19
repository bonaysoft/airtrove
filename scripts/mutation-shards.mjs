import { createHash } from 'node:crypto'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { pathToFileURL } from 'node:url'
import { changedLinesInScope, unitOf } from '../stryker.config.mjs'

const MAX_JOBS = 17
const TARGET_SECONDS = 90

function secondsPerMutant(file) {
  if (file.startsWith('server/modules/library/domain/')) return 1.6
  if (file.startsWith('server/modules/storage/')) return 0.14
  if (file.endsWith('/usecases/upload-relay.ts')) return 0.16
  if (file.endsWith('/usecases/download-uploads.ts')) return 1.5
  switch (unitOf(file)) {
    case 'server/modules/library':
    case 'server/modules/acquisition':
      return 0.65
    case 'server/modules/requests':
      return 0.7
    case 'shared':
      return 0.2
    default:
      return 1
  }
}

function parseRange(range) {
  const match = /^(.+):(\d+)-(\d+)$/.exec(range)
  if (!match) throw new Error(`Invalid mutation range: ${range}`)
  return { file: match[1], start: Number(match[2]), end: Number(match[3]) }
}

export async function instrument(lines, read = readFileSync) {
  const ranges = lines.map(parseRange)
  const { Instrumenter } = await import('@stryker-mutator/instrumenter')
  const instrumenter = new Instrumenter({ debug() {}, info() {}, isDebugEnabled: () => false, warn: console.warn })
  const files = Object.entries(Object.groupBy(ranges, (r) => r.file)).map(([name, spans]) => ({
    name,
    content: read(name, 'utf8'),
    mutate: spans.map(({ start, end }) => ({
      start: { line: start - 1, column: 0 },
      end: { line: end - 1, column: Number.MAX_SAFE_INTEGER },
    })),
  }))
  const { mutants } = await instrumenter.instrument(files, { plugins: null, excludedMutations: [], ignorers: [] })
  return { ranges, mutants }
}

function indivisibleRanges({ file, start, end }, mutants) {
  const parts = []
  let lastLine = start - 1
  for (const { location } of mutants) {
    const first = location.start.line + 1
    const last = location.end.line + 1
    if (first < start || last > end) continue
    if (first > lastLine) {
      if (parts.length) parts.at(-1).end = first - 1
      parts.push({ file, start: parts.length ? first : start, end, seconds: 0 })
    }
    lastLine = Math.max(lastLine, last)
    parts.at(-1).seconds += secondsPerMutant(file)
  }
  return parts.length ? parts : [{ file, start, end, seconds: 0 }]
}

function distribute({ unit, ranges, parts, count }) {
  if (count === 1) {
    return [
      {
        unit,
        lines: ranges.map((r) => `${r.file}:${r.start}-${r.end}`).join(','),
        seconds: parts.reduce((sum, part) => sum + part.seconds, 0),
      },
    ]
  }
  const jobs = Array.from({ length: count }, () => ({ seconds: 0, lines: [] }))
  for (const part of parts.sort((a, b) => b.seconds - a.seconds)) {
    const job = jobs.reduce((a, b) => (a.seconds <= b.seconds ? a : b))
    job.lines.push(`${part.file}:${part.start}-${part.end}`)
    job.seconds += part.seconds
  }
  return jobs.map((job) => ({ unit, lines: job.lines.join(','), seconds: job.seconds }))
}

function target(file, { location: { start, end }, mutatorName, replacement }, offset) {
  return JSON.stringify([
    file,
    start.line + offset,
    start.column + offset,
    end.line + offset,
    end.column + offset,
    mutatorName,
    replacement,
  ])
}

function digest(targets) {
  const hash = createHash('sha256').update(targets.sort().join('\n')).digest('hex')
  return `${targets.length}:${hash}`
}

export async function plan(lines, read) {
  const { ranges, mutants } = await instrument(lines, read)
  const byFile = Object.groupBy(
    mutants.sort((a, b) => a.location.start.line - b.location.start.line),
    (m) => m.fileName,
  )
  const units = Object.entries(Object.groupBy(ranges, (r) => unitOf(r.file))).map(([unit, ranges]) => {
    const parts = ranges.flatMap((r) => indivisibleRanges(r, byFile[r.file] ?? []))
    return {
      unit,
      ranges,
      parts,
      count: 1,
      seconds: parts.reduce((sum, part) => sum + part.seconds, 0),
      capacity: parts.filter((part) => part.seconds > 0).length,
    }
  })
  for (let jobs = units.length; jobs < MAX_JOBS; jobs++) {
    const next = units.filter((u) => u.count < u.capacity).sort((a, b) => b.seconds / b.count - a.seconds / a.count)[0]
    if (!next || next.seconds / next.count <= TARGET_SECONDS) break
    next.count++
  }
  return {
    shards: units
      .flatMap(distribute)
      .sort((a, b) => b.seconds - a.seconds)
      .map(({ unit, lines }, index) => ({ unit, lines, id: index + 1 })),
    targets: digest(mutants.map((m) => target(m.fileName, m, 1))),
  }
}

function readReport(name) {
  try {
    return JSON.parse(readFileSync(`reports/mutation/${name}`, 'utf8'))
  } catch (error) {
    throw new Error(`Mutation report ${name} is not valid JSON`, { cause: error })
  }
}

export function verifyReports(expected, reports) {
  const targets = reports.flatMap((report) =>
    Object.entries(report.files).flatMap(([file, result]) => result.mutants.map((mutant) => target(file, mutant, 0))),
  )
  const actual = digest(targets)
  if (actual !== expected)
    throw new Error(`Stryker reports do not match the original mutation targets. Expected ${expected}, got ${actual}`)
  console.log(`Verified ${targets.length} mutation targets`)
}

export async function verifyShard(lines, reports, read) {
  const { mutants } = await instrument(lines, read)
  const expected = digest(mutants.map((m) => target(m.fileName, m, 1)))
  // ! Stryker writes no report when the shard's lines hold no mutant.
  if (reports.length === 0 && mutants.length === 0) return verifyReports(expected, [])
  if (reports.length !== 1) throw new Error(`Expected one mutation report for the shard, found ${reports.length}`)
  verifyReports(expected, reports)
}

function shardReports() {
  if (!existsSync('reports/mutation')) return []
  return readdirSync('reports/mutation')
    .filter((name) => name.startsWith('stryker-') && name.endsWith('.json'))
    .map(readReport)
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  if (process.argv[2] === 'verify') {
    const reports = readdirSync('reports/mutation').filter(
      (name) => name.startsWith('stryker-') && name.endsWith('.json'),
    )
    verifyReports(
      process.env.MUTATE_TARGETS,
      reports.map(readReport),
    )
  } else if (process.argv[2] === 'verify-shard') {
    await verifyShard(changedLinesInScope, shardReports())
  } else {
    const { shards, targets } = await plan(changedLinesInScope)
    console.log(`shards=${JSON.stringify(shards)}`)
    console.log(`targets=${targets}`)
  }
}
