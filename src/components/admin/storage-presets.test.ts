import { describe, expect, it } from 'vitest'
import {
  buildR2Endpoint,
  buildRegionEndpoint,
  buildWizardStorageInput,
  capacityBytesToInput,
  createWizardForm,
  driveCredentials,
  driveCredentialsError,
  extractB2Region,
  parseCapacityInput,
  parseRcloneConfig,
  resolveWizardEndpoint,
  resolveWizardPrefix,
} from './storage-presets'

describe('storage-presets', () => {
  it('derives endpoints for Cloudflare R2, AWS, OSS, and COS presets', () => {
    expect(buildR2Endpoint('acc123')).toBe('https://acc123.r2.cloudflarestorage.com')
    expect(buildR2Endpoint('https://acc123.r2.cloudflarestorage.com')).toBe('https://acc123.r2.cloudflarestorage.com')
    expect(buildRegionEndpoint('s3_aws', 'ap-northeast-1')).toBe('https://s3.ap-northeast-1.amazonaws.com')
    expect(buildRegionEndpoint('s3_oss', 'oss-cn-hangzhou')).toBe('https://oss-cn-hangzhou.aliyuncs.com')
    expect(buildRegionEndpoint('s3_cos', 'ap-guangzhou')).toBe('https://cos.ap-guangzhou.myqcloud.com')
    expect(extractB2Region('https://s3.us-west-004.backblazeb2.com')).toBe('us-west-004')
  })

  it('builds StorageInput payloads for S3, ZPan, Google Drive, and OneDrive', () => {
    const r2 = createWizardForm('s3_r2', true)
    r2.r2AccountId = 'acc999'
    r2.bucket = 'movies'
    r2.accessKeyId = 'ak'
    r2.secretAccessKey = 'sk'
    expect(resolveWizardEndpoint(r2)).toBe('https://acc999.r2.cloudflarestorage.com')
    expect(resolveWizardPrefix(r2)).toBe('Airtrove')
    expect(buildWizardStorageInput(r2)).toMatchObject({
      kind: 's3',
      endpoint: 'https://acc999.r2.cloudflarestorage.com',
      bucket: 'movies',
      region: 'auto',
      prefix: 'Airtrove',
      forcePathStyle: true,
      isDefault: true,
    })

    const gdrive = createWizardForm('google_drive', false)
    gdrive.clientId = 'cid'
    gdrive.clientSecret = 'csec'
    gdrive.refreshToken = 'rtok'
    expect(resolveWizardPrefix(gdrive)).toBeNull()
    expect(buildWizardStorageInput(gdrive)).toMatchObject({
      kind: 'google_drive',
      bucket: 'root',
      prefix: null,
      credentials: { clientId: 'cid', clientSecret: 'csec', refreshToken: 'rtok' },
    })
  })

  it('parses rclone.conf sections for S3 providers, Google Drive, and OneDrive', () => {
    const b2 = parseRcloneConfig(
      '[my-b2]\ntype = s3\nprovider = Backblaze\nendpoint = https://s3.eu-central-003.backblazeb2.com\naccess_key_id = k1\nsecret_access_key = s1',
      true,
    )
    expect(b2?.form.presetId).toBe('s3_b2')
    expect(b2?.form.region).toBe('eu-central-003')

    const drive = parseRcloneConfig(
      '[gdrive]\ntype = drive\nclient_id = cid\nclient_secret = csec\ntoken = {"refresh_token":"1//abc"}\nroot_folder_id = folder123',
      false,
    )
    expect(drive?.form.presetId).toBe('google_drive')
    expect(drive?.form.refreshToken).toBe('1//abc')
    expect(drive?.form.bucket).toBe('folder123')

    const onedrive = parseRcloneConfig(
      '[od]\ntype = onedrive\nclient_id = cid2\ntoken = {"refresh_token":"od-tok"}\ndrive_id = d99',
      false,
    )
    expect(onedrive?.form.presetId).toBe('onedrive')
    expect(onedrive?.form.bucket).toBe('drives/d99')

    expect(parseRcloneConfig('not a config', false)).toBeNull()
  })

  it('converts and validates S3 capacity limit inputs in GB and TB', () => {
    const GB = 1024 ** 3
    const TB = 1024 ** 4
    expect(capacityBytesToInput(null)).toEqual({ value: '', unit: 'GB' })
    expect(capacityBytesToInput(500 * GB)).toEqual({ value: '500', unit: 'GB' })
    expect(capacityBytesToInput(600 * GB)).toEqual({ value: '600', unit: 'GB' })
    expect(capacityBytesToInput(2 * TB)).toEqual({ value: '2', unit: 'TB' })
    expect(capacityBytesToInput(1.5 * TB)).toEqual({ value: '1.5', unit: 'TB' })

    expect(parseCapacityInput('', 'GB')).toEqual({ bytes: null, valid: true })
    expect(parseCapacityInput('500', 'GB')).toEqual({ bytes: 500 * GB, valid: true })
    expect(parseCapacityInput('1.5', 'TB')).toEqual({ bytes: 1.5 * TB, valid: true })
    expect(parseCapacityInput('0', 'GB')).toEqual({ bytes: null, valid: false })
    expect(parseCapacityInput('-10', 'TB')).toEqual({ bytes: null, valid: false })
    expect(parseCapacityInput('abc', 'GB')).toEqual({ bytes: null, valid: false })

    const s3 = createWizardForm('s3_r2', true)
    s3.r2AccountId = 'acc999'
    s3.bucket = 'movies'
    s3.accessKeyId = 'ak'
    s3.secretAccessKey = 'sk'
    s3.capacityLimit = '2'
    s3.capacityUnit = 'TB'
    expect(buildWizardStorageInput(s3).capacityBytes).toBe(2 * TB)

    s3.capacityLimit = ''
    expect(buildWizardStorageInput(s3).capacityBytes).toBeUndefined()
  })
})

describe('cloud drive accounts', () => {
  it.each([
    'quark',
    'uc',
    'tianyi',
    'mobile',
    '123pan',
    'pikpak',
    'guangya',
  ] as const)('keeps only the intended %s credential and library location', (kind) => {
    const form = createWizardForm(kind, false)
    expect(driveCredentialsError(kind, form)).toBe('storageWizardFieldRequired')
    expect(driveCredentialsError(kind, form, true)).toBeUndefined()
    expect(driveCredentials(kind, form)).toEqual({})
    Object.assign(form, {
      driveSession: '  session  ',
      clientSecret: 'unrelated',
      refreshToken: 'unrelated',
      driveAuthorization: 'unrelated',
      locationMode: 'custom',
      prefix: 'My folder/Media',
    })
    expect(driveCredentialsError(kind, form)).toBeUndefined()
    const payload = buildWizardStorageInput(form)
    expect(payload).toMatchObject({ kind, prefix: 'My folder/Media', isEnabled: true, isDefault: false })
    expect(payload.credentials).toEqual({ driveSession: 'session' })
  })
  it('keeps the saved Xunlei identity for a blank edit and replaces its three values together', () => {
    const form = createWizardForm('xunlei', true)
    form.driveDeviceId = ' '
    expect(driveCredentials('xunlei', form)).toEqual({})
    expect(driveCredentialsError('xunlei', form, true)).toBeUndefined()
    form.driveDeviceId = 'device'
    form.driveSession = 'token'
    expect(driveCredentialsError('xunlei', form, true)).toBe('storageWizardFieldRequired')
    form.driveCaptchaToken = 'check'
    expect(driveCredentialsError('xunlei', form, true)).toBeUndefined()
    expect(JSON.parse(buildWizardStorageInput(form).credentials.driveSession!)).toEqual({
      access_token: 'token',
      device_id: 'device',
      captcha_token: 'check',
    })
  })
  it.each(['115', 'baidu'] as const)('sends the approval for %s without echoing the application secret', (kind) => {
    const form = createWizardForm(kind, true)
    form.driveSession = 'web'
    expect(driveCredentialsError(kind, form)).toBe('storageDriveSignInRequired')
    expect(driveCredentialsError(kind, form, true)).toBeUndefined()
    form.clientId = 'app'
    form.clientSecret = 'secret'
    expect(driveCredentialsError(kind, form, true)).toBe('storageDriveSignInRequired')
    form.driveAuthorization = 'approval'
    expect(driveCredentialsError(kind, form)).toBeUndefined()
    expect(buildWizardStorageInput(form).credentials).toEqual({ authorization: 'approval', driveSession: 'web' })
    form.driveSession = ''
    expect(buildWizardStorageInput(form).credentials).toEqual({ authorization: 'approval' })
  })
  it('leaves the optional Aliyun web session out of regular uploads', () => {
    const form = createWizardForm('aliyundrive', true)
    form.aliyunDriveAuthorization = 'approval'
    expect(buildWizardStorageInput(form).credentials).toEqual({ authorization: 'approval' })
    form.driveSession = ' web '
    expect(buildWizardStorageInput(form).credentials).toEqual({ authorization: 'approval', driveSession: 'web' })
  })
})
