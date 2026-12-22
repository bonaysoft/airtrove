import { describe, expect, it } from 'vitest'
import { driveHashes, pickHashes } from './looked-up-hashes'

const MiB = 1024 * 1024
const hashes = { md5: 'm', sha1: 's', gcid: 'g', prefixMd5: 'p', part4mMd5: ['a', 'b'], part10mMd5: ['c'] }

describe('the hashes a drive gets from an answer [spec: downloads/hash-cache/shares/share-looked-up]', () => {
  it('are the ones it asks for, with the parts in its own size', () => {
    expect(driveHashes({ algorithms: ['md5'] }, hashes)).toEqual({ md5: 'm' })
    expect(driveHashes({ algorithms: ['md5', 'partMd5'], partSizeBytes: 10 * MiB }, hashes)).toEqual({
      md5: 'm',
      partMd5: ['c'],
      partSizeBytes: 10 * MiB,
    })
    expect(driveHashes({ algorithms: ['md5', 'prefixMd5', 'partMd5'], partSizeBytes: 4 * MiB }, hashes)).toEqual({
      md5: 'm',
      prefixMd5: 'p',
      partMd5: ['a', 'b'],
      partSizeBytes: 4 * MiB,
    })
    expect(driveHashes({ algorithms: ['md5', 'gcid'], confirmOnly: ['gcid'] }, { md5: 'm' })).toEqual({ md5: 'm' })
  })

  it('are none when the answer or the cache lacks one of them', () => {
    expect(driveHashes({ algorithms: ['md5', 'sha256'] }, hashes)).toBeNull()
    expect(driveHashes({ algorithms: ['md5', 'partMd5'], partSizeBytes: 10 * MiB }, { md5: 'm' })).toBeNull()
    expect(driveHashes({ algorithms: ['md5', 'partMd5'], partSizeBytes: 5 * MiB }, hashes)).toBeNull()
  })

  it('are named as the cache names them', () => {
    expect(pickHashes(hashes, ['md5', 'part10mMd5', 'sha256'])).toEqual({ md5: 'm', part10mMd5: ['c'] })
  })
})
