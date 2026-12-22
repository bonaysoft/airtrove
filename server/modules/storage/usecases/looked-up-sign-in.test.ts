import { Buffer } from 'node:buffer'
import { createSecretSealer } from '@server/modules/platform/usecases/secret-sealer'
import { describe, expect, it, vi } from 'vitest'
import { mobileStorageGateway } from '../gateways/drives/mobile'
import type { StorageGateway, StorageRecord } from '../ports'
import { storageTakesLookedUpHashes } from './looked-up-sign-in'

const SECRET = '0123456789abcdef0123456789abcdef'
const OTHER_SECRET = 'fedcba9876543210fedcba9876543210'
const sealer = createSecretSealer(() => SECRET)
const otherSealer = createSecretSealer(() => OTHER_SECRET)
const basic = Buffer.from('pc:13800000000:secret').toString('base64')
const application = {
  clientId: 'app',
  clientSecret: 'secret',
  refreshToken: '{"deviceId":"d","token":"t","expiresAt":1}',
}

function record(credentialsEncrypted: string, options: StorageRecord['options'] = { forcePathStyle: true }) {
  return {
    id: 'mobile-1',
    name: 'Mobile',
    kind: 'mobile',
    credentialsEncrypted,
    options,
    isDefault: false,
    isEnabled: true,
  } as StorageRecord
}

function deps(storageGateways: Record<string, StorageGateway>, secretSealer = sealer) {
  return { storageGateways, secretSealer }
}

describe('a storage whose sign-in takes looked-up hashes', () => {
  it('answers for the credentials a mobile storage keeps [spec: downloads/hash-cache/shares/sign-in-without-look-ups]', async () => {
    const mobile = deps({ mobile: mobileStorageGateway })
    expect(await storageTakesLookedUpHashes(mobile, record(await sealer.seal(application)))).toBe(false)
    expect(await storageTakesLookedUpHashes(mobile, record(await sealer.seal({ cookieCloud: true })))).toBe(true)
    expect(await storageTakesLookedUpHashes(mobile, record(await sealer.seal({ driveSession: basic })))).toBe(true)
  })

  it('reads the credentials, not the cookie cloud flag beside them [spec: downloads/hash-cache/shares/sign-in-without-look-ups]', async () => {
    const mobile = deps({ mobile: mobileStorageGateway })
    expect(
      await storageTakesLookedUpHashes(
        mobile,
        record(await sealer.seal(application), { forcePathStyle: true, cookieCloud: true }),
      ),
    ).toBe(false)
    expect(await storageTakesLookedUpHashes(mobile, record(await sealer.seal({ cookieCloud: true })))).toBe(true)
  })

  it('answers false for credentials it cannot read [spec: downloads/hash-cache/shares/sign-in-without-look-ups]', async () => {
    const mobile = deps({ mobile: mobileStorageGateway })
    for (const sealed of ['', await otherSealer.seal({ cookieCloud: true }), await sealer.seal(null)]) {
      await expect(storageTakesLookedUpHashes(mobile, record(sealed))).resolves.toBe(false)
    }
  })

  it('does not decrypt for a gateway whose sign-ins do not differ [spec: downloads/hash-cache/shares/sign-in-without-look-ups]', async () => {
    const open = vi.fn(async () => ({ cookieCloud: true }))
    const secretSealer = { seal: vi.fn(), open, isSealed: () => true }
    expect(
      await storageTakesLookedUpHashes(
        deps({ mobile: { lookedUpHashes: () => ['md5'] } as unknown as StorageGateway }, secretSealer),
        record('unused'),
      ),
    ).toBe(true)
    expect(open).not.toHaveBeenCalled()
    expect(
      await storageTakesLookedUpHashes(
        deps({ mobile: { listShareFiles: async () => [] } as unknown as StorageGateway }, secretSealer),
        record('unused'),
      ),
    ).toBe(false)
    expect(open).not.toHaveBeenCalled()
  })
})
