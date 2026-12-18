import type { StorageKind } from '@shared/types/storage'
import type { StorageGateway } from '../ports'
import { aliyunDriveStorageGateway } from './aliyundrive'
import { aliyunDrive } from './drives/aliyun'
import { baiduDrive } from './drives/baidu'
import { baiduUpload } from './drives/baidu-upload'
import { drive115 } from './drives/drive115'
import { upload115 } from './drives/drive115-upload'
import { createDriveGateway } from './drives/gateway'
import { guangyaDrive, guangyaUpload } from './drives/guangya'
import { mobileDrive, mobileUpload } from './drives/mobile'
import { drive123, upload123 } from './drives/pan123'
import { pikpakDrive, xunleiDrive } from './drives/pikpak-xunlei'
import { pikpakUpload, xunleiUpload } from './drives/pikpak-xunlei-upload'
import { quarkDrive, ucDrive } from './drives/quark-uc'
import { quarkUpload, ucUpload } from './drives/quark-uc-upload'
import { openDriveShare } from './drives/share'
import { tianyiDrive, tianyiUpload } from './drives/tianyi'
import { googleDriveStorageGateway } from './google-drive'
import { oneDriveStorageGateway } from './onedrive'
import { s3StorageGateway } from './s3'
import { zpanStorageGateway } from './zpan'

export const storageGateways: Record<StorageKind, StorageGateway> = {
  s3: s3StorageGateway,
  quark: createDriveGateway('quark', quarkDrive, quarkUpload),
  uc: createDriveGateway('uc', ucDrive, ucUpload),
  '115': createDriveGateway('115', drive115, upload115),
  baidu: createDriveGateway('baidu', baiduDrive, baiduUpload),
  zpan: zpanStorageGateway,
  google_drive: googleDriveStorageGateway,
  '123pan': createDriveGateway('123pan', drive123, upload123),
  tianyi: createDriveGateway('tianyi', tianyiDrive, tianyiUpload),
  mobile: createDriveGateway('mobile', mobileDrive, mobileUpload),
  guangya: createDriveGateway('guangya', guangyaDrive, guangyaUpload),
  onedrive: oneDriveStorageGateway,
  aliyundrive: { ...aliyunDriveStorageGateway, openShare: openDriveShare(aliyunDrive) },
  pikpak: createDriveGateway('pikpak', pikpakDrive, pikpakUpload),
  xunlei: createDriveGateway('xunlei', xunleiDrive, xunleiUpload),
}
