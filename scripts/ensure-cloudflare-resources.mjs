import { spawnSync } from 'node:child_process'
import { experimental_readRawConfig } from 'wrangler'
import { R2_NOT_ENABLED, STREAM_BUFFER_BINDING, streamBufferNotice } from './deploy-worker.mjs'

const STREAM_BUFFER_ORPHAN_EXPIRY_DAYS = 1

function wrangler(args) {
  const result = spawnSync('wrangler', args, { encoding: 'utf8', shell: process.platform === 'win32' })
  return { ok: result.status === 0, output: `${result.stdout ?? ''}${result.stderr ?? ''}` }
}

function ensure(kind, name, infoArgs, createArgs, afterCreate = []) {
  if (wrangler(infoArgs).ok) {
    console.log(`${kind} ${name}: exists`)
    return
  }
  console.log(`${kind} ${name}: creating`)
  for (const args of [createArgs, ...afterCreate]) {
    const result = wrangler(args)
    if (!result.ok) {
      console.error(result.output)
      console.error(`Could not run "wrangler ${args.join(' ')}".`)
      process.exit(1)
    }
  }
}

const { rawConfig } = experimental_readRawConfig({ config: 'wrangler.toml' })

for (const { database_name: name } of rawConfig.d1_databases ?? []) {
  ensure('D1 database', name, ['d1', 'info', name], ['d1', 'create', name, '--no-update-config'])
}

for (const { binding, bucket_name: name } of rawConfig.r2_buckets ?? []) {
  const lifecycle =
    binding === STREAM_BUFFER_BINDING
      ? [['r2', 'bucket', 'lifecycle', 'add', name, 'expire-orphans', '--expire-days', String(STREAM_BUFFER_ORPHAN_EXPIRY_DAYS), '--force']]
      : []
  const info = wrangler(['r2', 'bucket', 'info', name])
  if (binding === STREAM_BUFFER_BINDING && !info.ok && R2_NOT_ENABLED.test(info.output)) {
    console.log(`R2 bucket ${name}: skipped. ${streamBufferNotice()}`)
    continue
  }
  ensure('R2 bucket', name, ['r2', 'bucket', 'info', name], ['r2', 'bucket', 'create', name, '--no-update-config'], lifecycle)
}

const queues = new Set((rawConfig.queues?.producers ?? []).map((producer) => producer.queue))
for (const name of queues) {
  ensure('Queue', name, ['queues', 'info', name], ['queues', 'create', name])
}
