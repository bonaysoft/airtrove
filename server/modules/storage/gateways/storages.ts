import type { StorageKind } from '@shared/types/storage'
import type { StorageGateway } from '../ports'
import { aliyunDriveStorageGateway } from './aliyundrive'
import { googleDriveStorageGateway } from './google-drive'
import { oneDriveStorageGateway } from './onedrive'
import { s3StorageGateway } from './s3'
import { zpanStorageGateway } from './zpan'

export const storageGateways: Record<StorageKind, StorageGateway> = {
  s3: s3StorageGateway,
  zpan: zpanStorageGateway,
  google_drive: googleDriveStorageGateway,
  onedrive: oneDriveStorageGateway,
  aliyundrive: aliyunDriveStorageGateway,
}
