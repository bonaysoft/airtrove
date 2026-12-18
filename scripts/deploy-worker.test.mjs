import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
  bucketPresence,
  generateSecret,
  isProductionDeploy,
  MIN_SECRET_LENGTH,
  needsInstanceSecret,
  validateSecret,
  R2_NOT_ENABLED,
  streamBufferBucket,
  withHiddenBanner,
  withoutStreamBuffer,
} from './deploy-worker.mjs'

describe('needsInstanceSecret', () => {
  it('makes a secret for a Worker without CRYPTO_SECRET, new or one that lost it, and keeps one it has [spec: instance/deploy-makes-missing-secret]', () => {
    assert.equal(needsInstanceSecret([]), true)
    assert.equal(needsInstanceSecret(['INSTANCE_SECRET', 'OTHER']), true)
    assert.equal(needsInstanceSecret(['CRYPTO_SECRET', 'OTHER']), false)
  })
})

describe('isProductionDeploy', () => {
  it('counts the production branch and a deploy that Workers Builds did not start', () => {
    assert.equal(isProductionDeploy(undefined), true)
    assert.equal(isProductionDeploy('main'), true)
    assert.equal(isProductionDeploy('t3/instance-secret-install-script'), false)
  })
})

describe('withHiddenBanner', () => {
  it('hides the banner with the value wrangler reads as a boolean', () => {
    assert.equal(withHiddenBanner().WRANGLER_HIDE_BANNER, 'true')
  })
})

describe('generateSecret', () => {
  it('makes 64 lowercase hex characters, which is twice the shortest secret allowed', () => {
    const secret = generateSecret()
    assert.match(secret, /^[0-9a-f]{64}$/)
    assert.equal(secret.length, MIN_SECRET_LENGTH * 2)
    assert.notEqual(generateSecret(), secret)
  })
})

describe('validateSecret', () => {
  it('accepts exactly what the runtime accepts', () => {
    assert.equal(validateSecret('x'.repeat(MIN_SECRET_LENGTH)), 'x'.repeat(MIN_SECRET_LENGTH))
    const generated = generateSecret()
    assert.equal(validateSecret(generated), generated)
  })

  it('refuses a secret shorter than the runtime minimum', () => {
    assert.throws(() => validateSecret('x'.repeat(MIN_SECRET_LENGTH - 1)), /at least 32 characters/)
  })

  it('refuses a value that a secret file would trim', () => {
    assert.throws(() => validateSecret(` ${'x'.repeat(MIN_SECRET_LENGTH)}`), /whitespace/)
    assert.throws(() => validateSecret(''), /missing/)
  })
})

const built = {
  name: 'airtrove',
  d1_databases: [{ binding: 'DB', database_name: 'airtrove' }],
  r2_buckets: [
    { binding: 'STREAM_BUFFER', bucket_name: 'airtrove-stream-buffer' },
    { binding: 'OTHER', bucket_name: 'other' },
  ],
}

describe('the stream buffer', () => {
  it('publishes the Worker without the stream buffer on an account without R2, keeping every other binding [spec: instance/deploy-without-r2]', () => {
    const notEnabled = 'Please enable R2 through the Cloudflare Dashboard. [code: 10042]'
    assert.equal(R2_NOT_ENABLED.test(notEnabled), true)
    assert.equal(bucketPresence({ ok: false, output: notEnabled }), false)
    assert.deepEqual(withoutStreamBuffer(built), {
      name: 'airtrove',
      d1_databases: [{ binding: 'DB', database_name: 'airtrove' }],
      r2_buckets: [{ binding: 'OTHER', bucket_name: 'other' }],
    })
    assert.deepEqual(withoutStreamBuffer({ name: 'airtrove', r2_buckets: [built.r2_buckets[0]] }), { name: 'airtrove' })
  })

  it('keeps the stream buffer when its bucket exists, and stops on an answer it cannot read [spec: instance/deploy-with-r2]', () => {
    assert.equal(streamBufferBucket(built), 'airtrove-stream-buffer')
    assert.equal(bucketPresence({ ok: true, output: '' }), true)
    assert.equal(bucketPresence({ ok: false, output: 'The specified bucket does not exist. [code: 10006]' }), false)
    assert.throws(() => bucketPresence({ ok: false, output: 'Authentication error [code: 10000]' }), /Could not tell/)
  })
})
