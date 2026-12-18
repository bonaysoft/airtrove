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
  mobile: { algorithms: ['sha256'] },
  guangya: { algorithms: ['md5', 'gcid', 'cid'] },
  pikpak: { algorithms: ['gcid'] },
  xunlei: { algorithms: ['gcid'] },
}

it('[spec: cloud-drives/uploads] registers an ordinary upload, a content check and same-drive copy on all eleven providers', async () => {
  expect([...SHARE_DRIVE_KINDS].sort()).toEqual([...Object.keys(plans), 'aliyundrive'].sort())
  for (const kind of SHARE_DRIVE_KINDS) {
    const gateway = storageGateways[kind]
    expect(gateway.createMultipartUpload).toBeTypeOf('function')
    expect(gateway.completeMultipartUpload).toBeTypeOf('function')
    expect(gateway.openShare).toBeTypeOf('function')
    expect(gateway.createDownloadRequest).toBeTypeOf('function')
    expect(Boolean(gateway.rangeProof)).toBe(kind === '115')
    expect(gateway.uploadMode).toBe(
      ['115', 'baidu', 'mobile', 'guangya', 'aliyundrive'].includes(kind) ? 'sequential' : undefined,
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
