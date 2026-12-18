import { SHARE_DRIVE_KINDS } from '@shared/types/storage'
import { expect, it } from 'vitest'
import type { StorageConfig } from '../ports'
import { openRapidUploadChallenge } from '../usecases/rapid-upload'
import { storageGateways } from './storages'

const plans = {
  '115': { algorithms: ['sha1', 'prefixSha1'] },
  baidu: { algorithms: ['md5', 'prefixMd5', 'partMd5'], partSizeBytes: 4194304 },
  quark: { algorithms: ['md5', 'sha1'] },
  uc: { algorithms: ['md5', 'sha1'] },
  '123pan': { algorithms: ['md5'] },
  tianyi: { algorithms: ['md5', 'partMd5'], partSizeBytes: 10485760 },
  mobile: { algorithms: ['md5'] },
  guangya: { algorithms: ['md5', 'gcid', 'cid'] },
  pikpak: { algorithms: ['gcid'] },
  xunlei: { algorithms: ['gcid'] },
}

it('[spec: cloud-drives/uploads] registers an upload and content check on all eleven providers and only declares authorized copy methods', async () => {
  expect([...SHARE_DRIVE_KINDS].sort()).toEqual([...Object.keys(plans), 'aliyundrive'].sort())
  for (const kind of SHARE_DRIVE_KINDS) {
    const gateway = storageGateways[kind]
    expect(gateway.createMultipartUpload).toBeTypeOf('function')
    expect(gateway.completeMultipartUpload).toBeTypeOf('function')
    const canTransfer = !['aliyundrive', 'baidu', '115', '123pan', 'mobile', 'quark'].includes(kind)
    expect(Boolean(gateway.listShareFiles)).toBe(canTransfer)
    expect(Boolean(gateway.transferShare)).toBe(canTransfer)
    expect(gateway.createDownloadRequest).toBeTypeOf('function')
    expect(Boolean(gateway.rangeProof)).toBe(kind === '115' || kind === 'quark')
    expect(gateway.uploadMode).toBe(
      ['115', 'baidu', 'mobile', 'guangya', 'quark', 'aliyundrive'].includes(kind) ? 'sequential' : undefined,
    )
    expect(Boolean(gateway.relayPart)).toBe(kind === 'baidu')
    if (kind === 'aliyundrive') {
      expect(gateway.rapidUploadSeed).toBeTypeOf('function')
      continue
    }
    const config: StorageConfig = {
      kind,
      bucket: 'disk',
      endpoint: '',
      region: 'auto',
      prefix: '',
      options: { forcePathStyle: true },
      credentials: {},
    }
    expect(await openRapidUploadChallenge('key', 'drive', config, gateway)).toEqual(plans[kind])
  }
})
