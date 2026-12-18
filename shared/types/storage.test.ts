import { expect, it } from 'vitest'
import { DEVICE_DRIVES, DRIVE_ORIGINS, isDeviceDrive, isSessionDrive, STORAGE_KINDS } from './storage'

it('[spec: cloud-drives/device] limits application pairing to 115, Baidu, Guangya and Mobile and keeps existing OAuth providers separate', () => {
  expect(DEVICE_DRIVES).toEqual(['115', 'baidu', 'guangya', 'mobile', 'quark'])
  expect(STORAGE_KINDS.filter(isDeviceDrive).sort()).toEqual(['115', 'baidu', 'guangya', 'mobile', 'quark'])
  expect(STORAGE_KINDS.filter(isSessionDrive).sort()).toEqual(Object.keys(DRIVE_ORIGINS).sort())
  for (const kind of ['', 'unknown', '115.com', 'pan.baidu.com']) {
    expect(isSessionDrive(kind)).toBe(false)
    expect(isDeviceDrive(kind)).toBe(false)
  }
})
