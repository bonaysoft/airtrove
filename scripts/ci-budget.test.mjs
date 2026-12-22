import assert from 'node:assert/strict'
import { test } from 'node:test'
import { measureSuite } from './ci-budget.mjs'
import { measureCriticalPath, readGraph, report, resolveJob } from './ci-budget.mjs'

const time = (seconds) => new Date(seconds * 1000).toISOString()
const step = (name, start, end) => ({ name, started_at: time(start), completed_at: time(end) })
const job = (name, start, end) => ({ ...step(name, start, end), steps: [step('Run', start, end)] })

test('the first run counts dependency waits but excludes runner setup, teardown and budget', () => {
  const build = job('build', 0, 250)
  build.steps = [step('Set up job', 0, 10), step('Build', 10, 30), step('Post Build', 30, 250)]
  const test = job('test', 50, 220)
  test.steps.push(step('Complete job', 220, 260))
  const jobs = [build, test, job('budget', 270, 280), { ...job('skipped', 0, 300), conclusion: 'skipped' }]
  assert.equal(measureSuite(1, () => ({ run_started_at: time(0), jobs })).seconds, 210)
})

test('a partial rerun excludes retained jobs even when GitHub relabels every job with this attempt', () => {
  const jobs = [job('static', 0, 90), job('shard', 484, 594), job('inventory', 603, 633)]
  const result = measureSuite(5, () => ({
    run_started_at: time(484),
    jobs: jobs.map((job) => ({ ...job, run_attempt: 5 })),
  }))
  assert.deepEqual(result, {
    attempt: 5,
    seconds: 149,
    jobs: [{ name: 'shard', seconds: 110 }, { name: 'inventory', seconds: 30 }],
  })
})

test('budget-only retries preserve the most recent real overrun', () => {
  const read = (attempt) => ({
    run_started_at: time(attempt * 300),
    jobs: [job('static', 300, 310), job('shard', 601, 812), job('budget', attempt * 300 + 220, attempt * 300 + 225)],
  })
  const result = measureSuite(4, read)
  assert.equal(result.attempt, 2)
  assert.equal(result.seconds, 211)
})

test('missing timing evidence cannot pass as a zero-second suite', () => {
  assert.throws(() => measureSuite(1, () => ({ run_started_at: time(0), jobs: [job('budget', 10, 20)] })), /No suite jobs/)
  assert.throws(() => measureSuite(1, () => ({ jobs: [job('test', 0, 5)] })), /Missing start time/)
})

const timedJob = (name, { created, started, completed }, steps, conclusion = 'success') => {
  let cursor = started
  const built = steps.map(([stepName, seconds]) => {
    const entry = step(stepName, cursor, cursor + seconds)
    cursor += seconds
    return entry
  })
  return {
    name,
    conclusion,
    created_at: time(created),
    started_at: time(started),
    completed_at: time(completed),
    steps: built,
  }
}

const slowCacheJobs = ({ shard1E2E = 78, shift = 0 } = {}) => [
  timedJob('e2e (shard 1/2)', { created: -5, started: 2, completed: 340 + shift }, [
    ['Set up job', 2],
    ['Run actions/checkout@v4', 9],
    ['Run pnpm/action-setup@v4', 2],
    ['Run actions/setup-node@v4', 35],
    ['Run pnpm install --frozen-lockfile', 10],
    ['Run echo "version=$(pnpm exec playwright --version)"', 1],
    ['Run actions/cache@v4', 58],
    ['Run pnpm exec playwright install chromium', 1],
    ['Run actions/setup-go@v5', 7],
    ['Run actions/cache/restore@v4', 101],
    ['Build the downloader the specs run', 6],
    ['Run actions/cache@v4', 19],
    ['E2E', shard1E2E],
    ['Run actions/upload-artifact@v4', 3],
    ['Post Run actions/setup-node@v4', 1],
  ]),
  timedJob('e2e (shard 2/2)', { created: -5, started: 7, completed: 175 }, [
    ['Set up job', 2],
    ['Run actions/checkout@v4', 5],
    ['Run pnpm/action-setup@v4', 1],
    ['Run actions/setup-node@v4', 5],
    ['Run pnpm install --frozen-lockfile', 12],
    ['Run echo "version=$(pnpm exec playwright --version)"', 1],
    ['Run actions/cache@v4', 3],
    ['Run pnpm exec playwright install chromium', 1],
    ['Run actions/setup-go@v5', 7],
    ['Run actions/cache/restore@v4', 16],
    ['Build the downloader the specs run', 7],
    ['Run actions/cache@v4', 1],
    ['E2E', 100],
    ['Run actions/upload-artifact@v4', 2],
    ['Post Run actions/setup-go@v5', 1],
  ]),
  timedJob('e2e', { created: 340 + shift, started: 345 + shift, completed: 348 + shift }, [
    ['Every e2e shard passed', 0],
  ]),
  timedJob('inventory', { created: 340 + shift, started: 347 + shift, completed: 381 + shift }, [
    ['Set up job', 2],
    ['Run actions/checkout@v4', 5],
    ['Run pnpm/action-setup@v4', 1],
    ['Run actions/setup-node@v4', 5],
    ['Run pnpm install --frozen-lockfile', 11],
    ['Run actions/download-artifact@v4', 1],
    ['Merged reports cover every test and spec', 7],
  ]),
  timedJob('test reports', { created: 340 + shift, started: 347 + shift, completed: 362 + shift }, [
    ['Set up job', 2],
    ['Run actions/checkout@v4', 6],
    ['Run actions/download-artifact@v4', 1],
    ['Run astral-sh/setup-uv@v10.4.2', 2],
    ["Cases within their layer's time", 1],
  ]),
]

test('a slow cache download passes the budget and warns about the end-to-end target', () => {
  const graph = readGraph()
  const read = () => ({ run_started_at: time(0), jobs: slowCacheJobs() })
  const suite = measureSuite(1, read)
  const path = measureCriticalPath(1, graph, read)
  const shard1 = path.jobs.find((job) => job.name === 'e2e (shard 1/2)')
  assert.deepEqual(shard1, { name: 'e2e (shard 1/2)', queue: 7, runner: 242, work: 96 })
  assert.deepEqual(path.path.map((job) => job.name), ['e2e (shard 2/2)', 'inventory'])
  assert.equal(path.work, 139)
  assert.equal(path.queue, 19)
  assert.equal(path.runner, 63)
  const { lines, failed } = report({ suite, path, budget: 180, target: 300 })
  assert.equal(failed, false)
  assert.ok(suite.seconds > 300)
  assert.ok(lines.some((line) => line.startsWith('::warning::')))
  assert.ok(!lines.some((line) => line.includes('::error::')))
})

test('a real regression in the same slow run fails on the critical path work', () => {
  const graph = readGraph()
  const jobs = slowCacheJobs({ shard1E2E: 178, shift: 100 })
  const read = () => ({ run_started_at: time(0), jobs })
  const suite = measureSuite(1, read)
  const path = measureCriticalPath(1, graph, read)
  assert.deepEqual(path.path.map((job) => job.name), ['e2e (shard 1/2)', 'inventory'])
  assert.equal(path.work, 214)
  const { lines, failed } = report({ suite, path, budget: 180, target: 300 })
  assert.equal(failed, true)
  const error = lines.find((line) => line.startsWith('::error::'))
  assert.ok(error)
  assert.match(error, /214/)
  assert.match(error, /180/)
  assert.match(error, /e2e \(shard 1\/2\) → inventory/)
})

test('a long queue on a passing run does not fail the budget', () => {
  const graph = readGraph()
  const jobs = [
    timedJob('test (web)', { created: -48, started: 105, completed: 220 }, [
      ['Set up job', 2],
      ['Run actions/checkout@v4', 5],
      ['Run actions/setup-node@v4', 6],
      ['Test', 102],
    ]),
    timedJob('coverage', { created: -48, started: 65, completed: 139 }, [
      ['Set up job', 2],
      ['Run actions/checkout@v4', 6],
      ['Run actions/setup-node@v4', 6],
      ['Coverage report', 60],
    ]),
    timedJob('inventory', { created: 220, started: 222, completed: 255 }, [
      ['Set up job', 2],
      ['Run actions/checkout@v4', 5],
      ['Run actions/setup-node@v4', 5],
      ['Run actions/download-artifact@v4', 6],
      ['Merged reports cover every test and spec', 15],
    ]),
  ]
  const read = () => ({ run_started_at: time(0), jobs })
  const suite = measureSuite(1, read)
  const path = measureCriticalPath(1, graph, read)
  assert.deepEqual(path.path.map((job) => job.name), ['test (web)', 'inventory'])
  assert.equal(path.work, 117)
  assert.equal(path.queue, 155)
  assert.equal(report({ suite, path, budget: 180, target: 300 }).failed, false)
})

test('jobs that fit alone fail when their work forms a chain', () => {
  const graph = readGraph()
  const jobs = [
    timedJob('test (web)', { created: 0, started: 0, completed: 170 }, [['Test', 170]]),
    timedJob('inventory', { created: 200, started: 200, completed: 220 }, [['Merge', 20]]),
  ]
  const read = () => ({ run_started_at: time(0), jobs })
  const path = measureCriticalPath(1, graph, read)
  assert.deepEqual(path.path.map((job) => job.name), ['test (web)', 'inventory'])
  assert.equal(path.work, 190)
  assert.equal(report({ suite: measureSuite(1, read), path, budget: 180, target: 300 }).failed, true)

  const withStatic = [...jobs, timedJob('static', { created: 0, started: 0, completed: 175 }, [['Static', 175]])]
  const readWithStatic = () => ({ run_started_at: time(0), jobs: withStatic })
  const pathWithStatic = measureCriticalPath(1, graph, readWithStatic)
  assert.deepEqual(pathWithStatic.path.map((job) => job.name), ['test (web)', 'inventory'])
  assert.equal(pathWithStatic.work, 190)
})

test('the budget boundary is inclusive at the limit', () => {
  const graph = { a: { name: null, needs: null } }
  const make = (work) => {
    const jobs = [timedJob('a', { created: 0, started: 0, completed: work }, [['Work', work]])]
    const read = () => ({ run_started_at: time(0), jobs })
    return report({
      suite: measureSuite(1, read),
      path: measureCriticalPath(1, graph, read),
      budget: 180,
      target: 300,
    })
  }
  assert.equal(make(180).failed, false)
  assert.equal(make(181).failed, true)
})

test('an unlisted action and a run step mentioning an action count as work', () => {
  const graph = { a: { name: null, needs: null } }
  const check = (stepName, seconds) => {
    const jobs = [timedJob('a', { created: 0, started: 0, completed: seconds }, [[stepName, seconds]])]
    const read = () => ({ run_started_at: time(0), jobs })
    const path = measureCriticalPath(1, graph, read)
    assert.equal(path.work, seconds)
    return report({ suite: measureSuite(1, read), path, budget: 180, target: 300 })
  }
  assert.equal(check('Run docker/build-push-action@v6', 200).failed, true)
  assert.equal(check('Run echo actions/cache@v4', 200).failed, true)
})

test('a partial rerun ignores a retained job with huge work', () => {
  const graph = {
    test: { name: 'test (${{ matrix.name }})', needs: null },
    inventory: { name: null, needs: ['test'] },
  }
  const read = () => ({
    run_started_at: time(1000),
    jobs: [
      timedJob('test (web)', { created: 0, started: 0, completed: 500 }, [['Test', 500]]),
      timedJob('test (api)', { created: 1000, started: 1000, completed: 1050 }, [['Test', 50]]),
      timedJob('inventory', { created: 1050, started: 1050, completed: 1070 }, [['Merge', 20]]),
    ],
  })
  const path = measureCriticalPath(2, graph, read)
  assert.equal(path.attempt, 2)
  assert.deepEqual(path.path.map((job) => job.name), ['test (api)', 'inventory'])
  assert.equal(path.work, 70)
  assert.equal(report({ suite: measureSuite(2, read), path, budget: 180, target: 300 }).failed, false)
})

test('a skipped job between two measured ones does not break the chain', () => {
  const graph = {
    a: { name: null, needs: null },
    b: { name: null, needs: 'a' },
    c: { name: null, needs: ['b'] },
  }
  const jobs = [
    timedJob('a', { created: 0, started: 0, completed: 100 }, [['Work', 100]]),
    timedJob('b', { created: 100, started: 100, completed: 200 }, [['Work', 100]], 'skipped'),
    timedJob('c', { created: 200, started: 200, completed: 250 }, [['Work', 50]]),
  ]
  const read = () => ({ run_started_at: time(0), jobs })
  const path = measureCriticalPath(1, graph, read)
  assert.deepEqual(path.path.map((job) => job.name), ['a', 'c'])
  assert.equal(path.work, 150)
})

test('a budget-only retry judges the last attempt with real work', () => {
  const graph = { a: { name: null, needs: null } }
  const read = (attempt) => ({
    run_started_at: time(attempt === 3 ? 600 : 300),
    jobs:
      attempt === 3
        ? [timedJob('budget', { created: 600, started: 600, completed: 605 }, [['Budget', 5]])]
        : [
            timedJob('a', { created: 300, started: 300, completed: 500 }, [['Work', 200]]),
            timedJob('budget', { created: 500, started: 500, completed: 505 }, [['Budget', 5]]),
          ],
  })
  const path = measureCriticalPath(3, graph, read)
  assert.equal(path.attempt, 2)
  assert.equal(path.work, 200)
  const suite = measureSuite(3, read)
  assert.equal(suite.attempt, 2)
  assert.equal(report({ suite, path, budget: 180, target: 300 }).failed, true)
})

test('missing timing evidence cannot pass the critical path', () => {
  const graph = { a: { name: null, needs: null } }
  assert.throws(
    () => measureCriticalPath(1, graph, () => ({ run_started_at: time(0), jobs: [] })),
    /No suite jobs/,
  )
  assert.throws(
    () =>
      measureCriticalPath(1, graph, () => ({
        run_started_at: time(0),
        jobs: [timedJob('unknown', { created: 0, started: 0, completed: 10 }, [['Work', 10]])],
      })),
    /matches no workflow job/,
  )
  assert.throws(
    () =>
      measureCriticalPath(1, graph, () => ({
        run_started_at: time(0),
        jobs: [
          {
            name: 'a',
            conclusion: 'success',
            created_at: time(0),
            started_at: time(0),
            completed_at: time(10),
            steps: [{ name: 'Run' }],
          },
        ],
      })),
    /Missing step timing/,
  )
})

test('the real workflow graph resolves display names and dependencies', () => {
  const graph = readGraph()
  assert.equal(resolveJob(graph, 'test (api)'), 'test')
  assert.equal(resolveJob(graph, 'e2e (shard 1/2)'), 'e2e_shards')
  assert.equal(resolveJob(graph, 'e2e'), 'e2e')
  assert.equal(resolveJob(graph, 'test reports'), 'reports')
  assert.deepEqual(graph.inventory.needs, ['test', 'coverage', 'e2e_shards'])
})

test('the report lists each job with queue, runner and work seconds', () => {
  const graph = readGraph()
  const read = () => ({ run_started_at: time(0), jobs: slowCacheJobs() })
  const { lines } = report({
    suite: measureSuite(1, read),
    path: measureCriticalPath(1, graph, read),
    budget: 180,
    target: 300,
  })
  assert.ok(lines.includes('e2e (shard 1/2): queue 7s, runner 242s, work 96s'))
})
