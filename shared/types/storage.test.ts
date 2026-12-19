import { expect, it } from 'vitest'
import {
  COOKIE_CLOUD_DRIVE_KINDS,
  COOKIE_CLOUD_PRIMARY_DRIVES,
  DEVICE_DRIVES,
  DRIVE_ORIGINS,
  isCookieCloudDrive,
  isCookieCloudPrimaryDrive,
  isDeviceDrive,
  isSessionDrive,
  STORAGE_KINDS,
} from './storage'

it('[spec: cloud-drives/device] limits application pairing to 115, Baidu, Guangya, Mobile and Quark and classifies CookieCloud drives', () => {
  expect(DEVICE_DRIVES).toEqual(['115', 'baidu', 'guangya', 'mobile', 'quark'])
  expect(STORAGE_KINDS.filter(isDeviceDrive).sort()).toEqual(['115', 'baidu', 'guangya', 'mobile', 'quark'])
  expect(STORAGE_KINDS.filter(isSessionDrive).sort()).toEqual(Object.keys(DRIVE_ORIGINS).sort())
  expect(STORAGE_KINDS.filter(isCookieCloudDrive).sort()).toEqual([...COOKIE_CLOUD_DRIVE_KINDS].sort())
  expect(STORAGE_KINDS.filter(isCookieCloudPrimaryDrive).sort()).toEqual([...COOKIE_CLOUD_PRIMARY_DRIVES].sort())
  for (const kind of ['', 'unknown', '115.com', 'pan.baidu.com']) {
    expect(isSessionDrive(kind)).toBe(false)
    expect(isDeviceDrive(kind)).toBe(false)
    expect(isCookieCloudDrive(kind)).toBe(false)
    expect(isCookieCloudPrimaryDrive(kind)).toBe(false)
  }
})
