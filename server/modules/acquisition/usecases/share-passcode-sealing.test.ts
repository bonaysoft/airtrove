import { describe, expect, it } from 'vitest'
import { sealStoredSharePasscodes } from './share-passcode-sealing'

describe('sealStoredSharePasscodes', () => {
  it('seals the stored share transfers and counts what the repo changed', async () => {
    expect(await sealStoredSharePasscodes({ shareTransfersRepo: { sealUnsealedPasscodes: async () => 3 } })).toBe(3)
  })

  it('changes nothing when the share transfers repo is absent or does not seal', async () => {
    expect(await sealStoredSharePasscodes({})).toBe(0)
    expect(await sealStoredSharePasscodes({ shareTransfersRepo: {} })).toBe(0)
  })
})
