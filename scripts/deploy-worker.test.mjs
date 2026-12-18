import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
  bucketPresence,
  decideInstanceSecret,
  generateSecret,
  isProductionDeploy,
  MIN_SECRET_LENGTH,
  validateSecret,
  R2_NOT_ENABLED,
  streamBufferBucket,
  withHiddenBanner,
  withoutStreamBuffer,
} from './deploy-worker.mjs'

const STORED = 'a-secret-d1-kept-0123456789abcdef'

describe('decideInstanceSecret', () => {
  it('keeps a secret the Worker already has', () => {
    assert.deepEqual(decideInstanceSecret({ stored: STORED, secretNames: ['CRYPTO_SECRET'], workerExists: true, hasMembers: true }), {
      action: 'keep',
    })
    assert.deepEqual(
      decideInstanceSecret({ stored: undefined, secretNames: ['CRYPTO_SECRET', 'OTHER'], workerExists: true, hasMembers: true }),
      { action: 'keep' },
    )
  })

  it('refuses the name the secret had before, even with a copy in D1, instead of rotating it', () => {
    assert.deepEqual(
      decideInstanceSecret({ stored: STORED, secretNames: ['INSTANCE_SECRET'], workerExists: true, hasMembers: true }),
      { action: 'legacy-name' },
    )
    assert.deepEqual(
      decideInstanceSecret({ stored: undefined, secretNames: ['INSTANCE_SECRET'], workerExists: true, hasMembers: true }),
      { action: 'legacy-name' },
    )
  })

  it('moves the copy D1 keeps into the Worker secret', () => {
    assert.deepEqual(decideInstanceSecret({ stored: STORED, secretNames: [], workerExists: true, hasMembers: true }), {
      action: 'adopt',
      value: STORED,
    })
  })

  it('makes one for a Worker that does not exist yet', () => {
    assert.deepEqual(decideInstanceSecret({ stored: undefined, secretNames: [], workerExists: false, hasMembers: false }), {
      action: 'generate',
      value: undefined,
    })
  })

  it('makes one for a Worker that Connect GitHub created before its first build, while D1 has no members [spec: instance/first-deploy-makes-secret]', () => {
    assert.deepEqual(decideInstanceSecret({ stored: undefined, secretNames: [], workerExists: true, hasMembers: false }), {
      action: 'generate',
      value: undefined,
    })
  })

  it('stops when D1 has members that a new secret would sign out [spec: instance/deploy-keeps-members-signed-in]', () => {
    assert.deepEqual(decideInstanceSecret({ stored: undefined, secretNames: [], workerExists: true, hasMembers: true }), {
      action: 'unknown',
    })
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
