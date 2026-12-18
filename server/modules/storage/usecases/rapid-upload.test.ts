import { describe, expect, it, vi } from 'vitest'
import type { StorageConfig, StorageGateway } from '../ports'
import { openRapidUploadChallenge, redeemRapidUploadTicket } from './rapid-upload'

const SECRET = '0123456789abcdef0123456789abcdef'

function storage(expiresAt = Date.now() + 2 * 60 * 60 * 1000) {
  const session = {
    accessToken: vi.fn(async () => 'current-token'),
    invalidate: vi.fn(),
    lease: vi.fn(async () => ({ accessToken: 'leased-token', expiresAt })),
  }
  const config = { kind: 'aliyundrive', bucket: 'resource', session } as unknown as StorageConfig
  const gateway = { rapidUploadSeed: (token: string) => `seed-of-${token}` } as unknown as StorageGateway
  return { session, config, gateway }
}

describe('rapid upload challenge', () => {
  it('answers no challenge for a storage that cannot store a file by its content', async () => {
    const { config } = storage()
    await expect(openRapidUploadChallenge(SECRET, 'storage-1', config, {} as StorageGateway)).resolves.toBeNull()
  })

  it('binds the seed and the ticket to the access token it lends for the manifest', async () => {
    const { session, config, gateway } = storage()
    const challenge = await openRapidUploadChallenge(SECRET, 'storage-1', config, gateway)
    expect(challenge?.seed).toBe('seed-of-leased-token')
    expect(challenge?.ticket).not.toContain('leased-token')
    expect(session.lease).toHaveBeenCalledWith(60 * 60 * 1000)

    const ticketed = await redeemRapidUploadTicket(SECRET, 'storage-1', config, gateway, challenge?.ticket ?? '')
    expect(ticketed?.seed).toBe('seed-of-leased-token')
    await expect(ticketed?.config.session?.accessToken()).resolves.toBe('leased-token')
    ticketed?.config.session?.invalidate()
    await expect(ticketed?.config.session?.accessToken()).resolves.toBe('current-token')
    expect(session.invalidate).not.toHaveBeenCalled()
    ticketed?.config.session?.invalidate()
    expect(session.invalidate).toHaveBeenCalledTimes(1)
  })

  it('ignores a ticket of another storage, an expired one, or a forged one', async () => {
    const { config, gateway } = storage()
    const challenge = await openRapidUploadChallenge(SECRET, 'storage-1', config, gateway)
    await expect(
      redeemRapidUploadTicket(SECRET, 'storage-2', config, gateway, challenge?.ticket ?? ''),
    ).resolves.toBeNull()
    await expect(redeemRapidUploadTicket(SECRET, 'storage-1', config, gateway, 'forged')).resolves.toBeNull()

    const stale = storage(Date.now() + 30 * 1000)
    const expiring = await openRapidUploadChallenge(SECRET, 'storage-1', stale.config, stale.gateway)
    await expect(
      redeemRapidUploadTicket(SECRET, 'storage-1', stale.config, stale.gateway, expiring?.ticket ?? ''),
    ).resolves.toBeNull()
  })
})
