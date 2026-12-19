import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { test } from 'node:test'
import { instrument, plan, verifyReports, verifyShard } from './mutation-shards.mjs'

function config(env) {
  return JSON.parse(
    execFileSync(
      process.execPath,
      ['--input-type=module', '-e', "import config from './stryker.config.mjs'; console.log(JSON.stringify(config))"],
      { env, encoding: 'utf8' },
    ),
  )
}

const hot = 'server/modules/library/domain/hot.ts'
const functions = Array.from(
  { length: 80 },
  (_, i) =>
    `export function f${i}(x: number) {
  if (x > 0) return true
  return false
}`,
).join('\n')

function lineNumbers(range) {
  const [file, span] = range.split(':')
  const [start, end] = span.split('-').map(Number)
  return Array.from({ length: end - start + 1 }, (_, i) => `${file}:${start + i}`)
}

async function reportFor({ unit, lines, id }) {
  const options = config({ MUTATE_UNIT: unit, MUTATE_LINES: lines, MUTATE_SHARD: String(id) })
  assert.deepEqual(options.testFiles, [`${unit}/**/*.test.ts`])
  assert.deepEqual(options.mutate, lines.split(','))
  assert.equal(options.coverageAnalysis, 'perTest')
  assert.equal(options.disableBail, false)
  assert.equal(options.ignoreStatic, true)
  assert.equal(options.allowEmpty, true)
  assert.equal(options.jsonReporter.fileName, `reports/mutation/stryker-${unit.replaceAll('/', '-')}-${id}.json`)
  const { mutants } = await instrument(options.mutate, () => functions)
  for (const { location } of mutants) {
    for (const position of [location.start, location.end]) {
      position.line++
      position.column++
    }
  }
  return { files: { [hot]: { mutants } } }
}

test('splitting a hot file preserves multiline mutants and every changed line exactly once', async () => {
  const lines = [`${hot}:1-160`, `${hot}:165-201`, `${hot}:209-209`]
  const { shards, targets } = await plan(lines, () => functions)
  assert.ok(shards.length > 1)
  assert.equal(new Set(shards.map((shard) => shard.id)).size, shards.length)
  assert.deepEqual(
    shards.flatMap((shard) => shard.lines.split(',').flatMap(lineNumbers)).sort(),
    lines.flatMap(lineNumbers).sort(),
  )
  const reports = await Promise.all(shards.map(reportFor))
  verifyReports(targets, reports.toReversed())
  assert.throws(() => verifyReports(targets, reports.slice(1)), /mutation targets/)
  assert.throws(() => verifyReports(targets, [...reports, reports[0]]), /mutation targets/)
  const first = reports[0].files[hot].mutants
  first[0] = first[1]
  assert.throws(() => verifyReports(targets, reports), /mutation targets/)
})

test('the job limit is shared across units without dropping small units or crossing test scopes', async () => {
  const units = ['server/modules/library', 'server/modules/acquisition', 'server/kernel', 'shared']
  const lines = units.map((unit, i) => `${unit}/domain/hot.ts:1-${i === 3 ? 1 : 320}`)
  const { shards } = await plan(lines, () => functions)
  assert.equal(shards.length, 17)
  assert.deepEqual(new Set(shards.map((s) => s.unit)), new Set(units))
  assert.deepEqual(
    shards.filter((s) => s.unit === 'shared').map((s) => s.lines),
    [lines[3]],
  )
  for (const shard of shards) assert.ok(shard.lines.split(',').every((line) => line.startsWith(`${shard.unit}/`)))
})

test('only unit sources enter the matrix, including changes without mutants', async () => {
  const excluded = [
    'server/main.ts',
    'server/api-tests/a.ts',
    'server/modules/library/http/a.ts',
    'server/modules/library/repos/a.ts',
    'shared/a.test.ts',
    'shared/a.d.ts',
    'src/page.ts',
  ].map((f) => `${f}:1-1`)
  assert.deepEqual(config({ MUTATE_LINES: excluded.join(',') }).mutate, [])
  assert.deepEqual((await plan([])).shards, [])
  const lines = 'shared/types.ts:1-1'
  const { shards } = await plan([lines], () => 'export type Book = string')
  assert.deepEqual(shards, [{ unit: 'shared', lines, id: 1 }])
  await verifyShard([lines], [], () => 'export type Book = string')
  await assert.rejects(verifyShard([`${hot}:1-4`], [], () => functions), /Expected one mutation report/)
})

test('weekly runs keep their whole unit, test settings and report name', () => {
  const unit = 'server/modules/library'
  const weekly = config({ MUTATE_UNIT: unit })
  assert.deepEqual(weekly.mutate, [
    `${unit}/**/*.ts`,
    '!**/*.{test,d}.ts',
    '!server/*.ts',
    '!server/{api-tests,db,durable-objects,openapi,test-support}/**',
    '!server/modules/*/{repos,http}/**',
  ])
  assert.deepEqual(weekly.testFiles, [`${unit}/**/*.test.ts`])
  assert.equal(weekly.jsonReporter.fileName, 'reports/mutation/stryker-server-modules-library.json')
  assert.equal(weekly.disableBail, true)
  assert.equal(weekly.coverageAnalysis, 'perTest')
  assert.equal(weekly.ignoreStatic, false)
  assert.equal(weekly.allowEmpty, false)
})
