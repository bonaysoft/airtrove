import { describe, expect, it } from 'vitest'
import { sealStoredCredentials } from './credential-sealing'

describe('sealStoredCredentials', () => {
  it('seals the indexers and counts them', async () => {
    const result = await sealStoredCredentials({
      indexersRepo: { sealUnsealedCredentials: async () => 3 },
    })
    expect(result).toEqual({ indexers: 3 })
  })
})
