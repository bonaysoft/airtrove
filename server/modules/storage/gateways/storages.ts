import type { StorageKind } from '@shared/types/storage'
import type { StorageGateway } from '../ports'
import { aliyunDriveStorageGateway } from './aliyundrive'
import { baiduStorageGateway } from './drives/baidu-upload'
import { drive115StorageGateway } from './drives/drive115-upload'
import { guangyaStorageGateway } from './drives/guangya'
import { mobileStorageGateway } from './drives/mobile'
import { pan123StorageGateway } from './drives/pan123'
import { pikpakStorageGateway, xunleiStorageGateway } from './drives/pikpak-xunlei-upload'
import { quarkStorageGateway } from './drives/quark'
import { tianyiStorageGateway } from './drives/tianyi'
import { ucStorageGateway } from './drives/uc-upload'
import { googleDriveStorageGateway } from './google-drive'
import { oneDriveStorageGateway } from './onedrive'
import { s3StorageGateway } from './s3'
import { zpanStorageGateway } from './zpan'

export const storageGateways: Record<StorageKind, StorageGateway> = {
  s3: s3StorageGateway,
  quark: quarkStorageGateway,
  uc: ucStorageGateway,
  '115': drive115StorageGateway,
  baidu: baiduStorageGateway,
  zpan: zpanStorageGateway,
  google_drive: googleDriveStorageGateway,
  '123pan': pan123StorageGateway,
  tianyi: tianyiStorageGateway,
  mobile: mobileStorageGateway,
  guangya: guangyaStorageGateway,
  onedrive: oneDriveStorageGateway,
  aliyundrive: aliyunDriveStorageGateway,
  pikpak: pikpakStorageGateway,
  xunlei: xunleiStorageGateway,
}
