import { describe, expect, it } from 'vitest'
import { type IngestCapabilities, ingestMethods } from './ingest-plan'

const quark: IngestCapabilities = {
  storageKind: 'quark',
  transfersShares: true,
  reusesDigests: true,
  shareSources: ['aliyundrive'],
  readableShares: ['quark', 'aliyundrive'],
}

describe('ingestMethods', () => {
  it('downloads a torrent or file whatever the drive', () => {
    expect(ingestMethods({ protocol: null }, null)).toEqual(['download'])
    expect(ingestMethods({ protocol: 'http' }, quark)).toEqual(['download'])
  })

  it('transfers a share on the same drive before reading it, and tries an instant copy of one on another', () => {
    expect(ingestMethods({ protocol: 'cloudshare', provider: 'quark' }, quark)).toEqual(['transfer', 'download'])
    expect(ingestMethods({ protocol: 'cloudshare', provider: 'aliyundrive' }, quark)).toEqual(['instant', 'download'])
  })

  it('offers nothing a drive cannot do', () => {
    const plain = { ...quark, transfersShares: false, reusesDigests: false, readableShares: [] }
    expect(ingestMethods({ protocol: 'cloudshare', provider: 'quark' }, plain)).toEqual([])
    expect(ingestMethods({ protocol: 'cloudshare', provider: 'aliyundrive' }, plain)).toEqual([])
    expect(ingestMethods({ protocol: 'cloudshare', provider: 'baidu' }, quark)).toEqual([])
    expect(ingestMethods({ protocol: 'cloudshare' }, quark)).toEqual([])
    expect(ingestMethods({ protocol: 'cloudshare', provider: 'quark' }, null)).toEqual([])
  })
})
