import {
  type CookieCloudSummary,
  type DeviceDriveKind,
  isCookieCloudDrive,
  isCookieCloudPrimaryDrive,
  isDeviceDrive,
  type SessionDriveKind,
} from '@shared/types/storage'
import { ExternalLink, KeyRound, LoaderCircle, QrCode, RefreshCw } from 'lucide-react'
import { QRCodeSVG } from 'qrcode.react'
import { useEffect, useId, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { checkDriveSignIn, type DriveSignIn, startDriveSignIn } from '@/shared/api'
import { cn } from '@/shared/lib/utils'
import { Input } from '@/shared/ui/input'
import { adminButtonClass, adminButtonLightClass, DotLabel } from './admin-ui'
import { ProviderGuideCard } from './provider-guide-card'
import { ALIYUNDRIVE_DEFAULT_RELAY, type DriveFieldsState, isUsingCookieCloud } from './storage-presets'

const clientIdLabels = {
  '115': 'App ID',
  mobile: 'App ID',
  baidu: 'API Key',
  guangya: 'Client ID',
  quark: 'Client ID',
} as const satisfies Record<DeviceDriveKind, string>

type FieldProps = {
  kind: SessionDriveKind
  value: DriveFieldsState
  cookieCloud?: CookieCloudSummary
  cookieCloudTaken?: boolean
  onChange: (patch: Partial<DriveFieldsState>) => void
  onOpenCookieCloud?: () => void
  editing?: boolean
  error?: string
}

function ModeOptionCard({
  selected,
  disabled,
  badge,
  title,
  description,
  onClick,
}: {
  selected: boolean
  disabled?: boolean
  badge?: string
  title: string
  description: string
  onClick: () => void
}) {
  return (
    <button
      type="button"
      disabled={disabled}
      aria-pressed={selected}
      onClick={onClick}
      className={cn(
        'flex flex-col items-start rounded-xl border p-3 text-left transition-colors',
        disabled
          ? 'cursor-not-allowed border-line bg-ground/60 opacity-55'
          : selected
            ? 'border-ink/40 bg-glass-hover'
            : 'border-line bg-ground hover:border-ink/20 hover:bg-glass',
      )}
    >
      <div className="flex w-full items-center justify-between gap-1.5">
        <b className="font-semibold text-[13px] text-ink">{title}</b>
        {badge ? (
          <span
            className={cn(
              'rounded-full px-1.5 py-0.5 font-semibold text-[10px]',
              disabled ? 'border border-line bg-glass text-ink-3' : 'bg-brand text-brand-ink',
            )}
          >
            {badge}
          </span>
        ) : null}
      </div>
      <span className="mt-1 text-[12px] text-ink-3 leading-snug">{description}</span>
    </button>
  )
}

export function DriveFields({
  kind,
  value,
  cookieCloud,
  cookieCloudTaken,
  onChange,
  onOpenCookieCloud,
  editing,
  error,
}: FieldProps) {
  const { t } = useTranslation()
  const idPrefix = useId()
  const device = isDeviceDrive(kind)
  const cookieCloudOnly = kind === 'uc' || kind === 'tianyi' || kind === 'quark'
  const cookieCloudOptional = isCookieCloudPrimaryDrive(kind) && !cookieCloudOnly
  const usingCookieCloud = isUsingCookieCloud(kind, value)
  const baiduOpenList = kind === 'baidu' && value.baiduMode === 'openlist'
  const baiduRelay = (value.baiduRelay ?? ALIYUNDRIVE_DEFAULT_RELAY).trim()
  const cookieCloudConfigured = Boolean(cookieCloud?.configured)
  const cookieCloudDetected = isCookieCloudDrive(kind) && Boolean(cookieCloud?.drives?.includes(kind))
  const [pending, setPending] = useState(false)
  const [scan, setScan] = useState<DriveSignIn | null>(null)
  const [scanned, setScanned] = useState(false)
  const [failure, setFailure] = useState('')
  const run = useRef(0)
  useEffect(
    () => () => {
      run.current += 1
    },
    [],
  )

  function change(patch: Partial<DriveFieldsState>) {
    run.current += 1
    setPending(false)
    setScan(null)
    setFailure('')
    onChange({ ...patch, driveAuthorization: '' })
  }

  function selectAuthMode(useCookieCloud: boolean) {
    if (useCookieCloud === usingCookieCloud) return
    change({
      useCookieCloud,
      clientId: '',
      clientSecret: '',
      appKey: '',
      openListAccess: undefined,
      openListRefresh: undefined,
    })
  }

  function selectBaiduMode(mode: 'openlist' | 'app') {
    if ((value.baiduMode ?? 'app') === mode) return
    change({
      baiduMode: mode,
      baiduRelay: value.baiduRelay || ALIYUNDRIVE_DEFAULT_RELAY,
      baiduAccessToken: '',
      baiduRefreshToken: '',
      clientId: '',
      clientSecret: '',
    })
  }

  async function signIn() {
    if (!isDeviceDrive(kind)) return
    const id = ++run.current
    setFailure('')
    setPending(true)
    setScanned(false)
    try {
      if (baiduOpenList) {
        const result = await checkDriveSignIn({
          kind: 'baidu',
          source: 'openlist',
          relay: baiduRelay,
          accessToken: value.baiduAccessToken?.trim() ?? '',
          refreshToken: value.baiduRefreshToken?.trim() ?? '',
        })
        if (id !== run.current) return
        if (result.status === 'authorized') {
          onChange({ driveAuthorization: result.authorization, baiduAccessToken: '', baiduRefreshToken: '' })
        } else {
          setFailure(t('storageDriveBaiduRelayFailed'))
        }
        return
      }
      const result = await startDriveSignIn({
        kind,
        clientId: value.clientId.trim(),
        ...(kind === 'mobile' ? { appKey: value.appKey.trim(), clientSecret: value.clientSecret.trim() } : {}),
        ...(kind === 'baidu' ? { clientSecret: value.clientSecret.trim() } : {}),
      })
      if (id !== run.current) return
      setScan(result)
      if (kind === 'mobile') return
      while (id === run.current && Date.now() < result.expiresAt) {
        await new Promise((resolve) => setTimeout(resolve, result.interval * 1000))
        if (id !== run.current) return
        if (Date.now() >= result.expiresAt) break
        const check = await checkDriveSignIn(result.scan)
        if (id !== run.current) return
        setScanned(check.status === 'scanned')
        if (check.status === 'authorized') {
          onChange({ driveAuthorization: check.authorization })
          return
        }
      }
      if (id === run.current) setFailure(t('storageDriveSignInExpired'))
    } catch {
      if (id === run.current) setFailure(t(baiduOpenList ? 'storageDriveBaiduRelayFailed' : 'storageDriveSignInFailed'))
    } finally {
      if (id === run.current) {
        setPending(false)
        if (kind !== 'mobile') setScan(null)
      }
    }
  }

  async function finishMobile() {
    if (!scan) return
    const id = ++run.current
    setPending(true)
    try {
      const result = await checkDriveSignIn(scan.scan)
      if (id !== run.current) return
      if (result.status === 'authorized') onChange({ driveAuthorization: result.authorization })
      else setFailure(t('storageDriveSignInFailed'))
    } catch {
      if (id !== run.current) setFailure(t('storageDriveSignInFailed'))
    } finally {
      if (id === run.current) {
        setPending(false)
        setScan(null)
      }
    }
  }

  const field = (
    key: Exclude<keyof DriveFieldsState, 'useCookieCloud' | 'baiduMode'>,
    label: string,
    secret = true,
  ) => (
    <label key={key} htmlFor={`${idPrefix}-${key}`} className="block">
      <span className="mb-1.5 block font-medium text-[12px] text-ink-3 uppercase tracking-[0.08em]">{label}</span>
      <Input
        id={`${idPrefix}-${key}`}
        name={key}
        aria-invalid={Boolean(error || failure)}
        aria-describedby={error || failure ? `${idPrefix}-error` : undefined}
        type={secret ? 'password' : 'text'}
        autoComplete={secret ? 'new-password' : 'off'}
        spellCheck={false}
        className="font-mono font-normal mouse:text-[13px]"
        value={value[key] ?? ''}
        placeholder={editing ? t('leaveBlankToKeep') : undefined}
        onChange={(event) => change({ [key]: event.target.value })}
      />
    </label>
  )

  const signInDisabled =
    pending ||
    (baiduOpenList
      ? !baiduRelay || !value.baiduAccessToken?.trim() || !value.baiduRefreshToken?.trim()
      : (kind === 'mobile' && (!value.appKey.trim() || !value.clientSecret.trim())) ||
        !value.clientId.trim() ||
        (kind === 'baidu' && !value.clientSecret.trim()))

  const isQrDrive = kind === '115' || kind === 'guangya'
  const baiduRelayOrigin = (() => {
    try {
      return new URL(baiduRelay || ALIYUNDRIVE_DEFAULT_RELAY).origin
    } catch {
      return ALIYUNDRIVE_DEFAULT_RELAY
    }
  })()

  return (
    <div className="flex flex-col gap-4">
      {cookieCloudOptional ? (
        <div className="grid gap-2.5 sm:grid-cols-2">
          <ModeOptionCard
            selected={usingCookieCloud}
            disabled={cookieCloudTaken}
            badge={t(cookieCloudTaken ? 'storageDriveAlreadyAdded' : 'storageWizardRecommended')}
            title={t('storageDriveModeCookieCloud')}
            description={t(cookieCloudTaken ? 'storageDriveCookieCloudTakenDesc' : 'storageDriveModeCookieCloudDesc')}
            onClick={() => selectAuthMode(true)}
          />
          <ModeOptionCard
            selected={!usingCookieCloud}
            title={t('storageDriveModeApp')}
            description={t('storageDriveModeAppDesc')}
            onClick={() => selectAuthMode(false)}
          />
        </div>
      ) : null}

      {kind === 'baidu' ? (
        <div className="grid gap-2.5 sm:grid-cols-2">
          <ModeOptionCard
            selected={baiduOpenList}
            badge={t('storageWizardRecommended')}
            title={t('storageDriveBaiduModeOpenList')}
            description={t('storageDriveBaiduModeOpenListDesc')}
            onClick={() => selectBaiduMode('openlist')}
          />
          <ModeOptionCard
            selected={!baiduOpenList}
            title={t('storageDriveModeApp')}
            description={t('storageDriveModeAppDesc')}
            onClick={() => selectBaiduMode('app')}
          />
        </div>
      ) : null}

      {usingCookieCloud ? (
        <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-line bg-glass p-3.5">
          <div className="min-w-0 flex-1 space-y-1">
            {cookieCloudDetected ? (
              <DotLabel tone="ok">{t('storageDriveCookieCloudReady')}</DotLabel>
            ) : (
              <>
                <DotLabel tone={cookieCloudConfigured ? 'warn' : 'off'}>
                  {t(cookieCloudConfigured ? 'storageDriveCookieCloudMissing' : 'storageDriveCookieCloudNotConfigured')}
                </DotLabel>
                <p className="text-[12px] text-ink-3 leading-relaxed">{t('storageDriveCookieCloudHint')}</p>
              </>
            )}
          </div>
          {onOpenCookieCloud ? (
            <button
              type="button"
              className={cookieCloudDetected ? adminButtonClass : adminButtonLightClass}
              onClick={onOpenCookieCloud}
            >
              <RefreshCw className="size-3.5" aria-hidden="true" />
              {t(cookieCloudConfigured ? 'cookieCloudManage' : 'cookieCloudConfigure')}
            </button>
          ) : null}
        </div>
      ) : (
        <>
          {baiduOpenList ? null : <ProviderGuideCard id={kind} />}

          {device ? (
            <>
              {baiduOpenList ? (
                <div className="flex flex-col gap-3.5">
                  <div>
                    <div className="mb-1.5 flex items-center justify-between gap-2">
                      <label
                        htmlFor={`${idPrefix}-baiduRelay`}
                        className="font-medium text-[12px] text-ink-3 uppercase tracking-[0.08em]"
                      >
                        {t('storageAliyunDriveRelay')}
                      </label>
                      <a
                        href={baiduRelayOrigin}
                        target="_blank"
                        rel="noreferrer"
                        className="inline-flex items-center gap-1 font-medium text-[12px] text-ink underline underline-offset-4 hover:text-ink-2"
                      >
                        {t('storageDriveBaiduOpenListOpen')}
                        <ExternalLink className="size-3" aria-hidden="true" />
                      </a>
                    </div>
                    <Input
                      id={`${idPrefix}-baiduRelay`}
                      type="url"
                      value={value.baiduRelay ?? ALIYUNDRIVE_DEFAULT_RELAY}
                      placeholder={ALIYUNDRIVE_DEFAULT_RELAY}
                      className="font-mono font-normal mouse:text-[13px]"
                      onChange={(event) => change({ baiduRelay: event.target.value })}
                    />
                    <p className="mt-1 text-[12px] text-ink-3">{t('storageAliyunDriveRelayHint')}</p>
                  </div>
                  <p className="rounded-xl border border-line bg-glass/50 px-3.5 py-2.5 text-[12px] text-ink-2 leading-relaxed">
                    {t('storageDriveBaiduOpenListGuide')}
                  </p>
                  {!value.driveAuthorization ? (
                    <div className="grid gap-3.5 sm:grid-cols-2">
                      {field('baiduAccessToken', 'Access Token')}
                      {field('baiduRefreshToken', 'Refresh Token')}
                    </div>
                  ) : null}
                </div>
              ) : (
                <div
                  className={cn(
                    'grid gap-3.5',
                    kind === '115' || kind === 'guangya' ? 'grid-cols-1' : 'sm:grid-cols-2',
                  )}
                >
                  {field('clientId', clientIdLabels[kind], false)}
                  {kind === 'mobile' ? field('appKey', 'App Key') : null}
                  {kind === 'baidu' || kind === 'mobile' ? field('clientSecret', 'Secret Key') : null}
                </div>
              )}

              <div className="flex flex-col gap-3 rounded-xl border border-line bg-glass p-3.5">
                {value.driveAuthorization && !scan ? (
                  <div className="flex flex-wrap items-center justify-between gap-2" role="status">
                    <DotLabel tone="ok">{t('storageDriveLinked')}</DotLabel>
                    <button
                      type="button"
                      className={adminButtonClass}
                      disabled={!baiduOpenList && signInDisabled}
                      onClick={() => {
                        if (baiduOpenList) change({ baiduAccessToken: '', baiduRefreshToken: '' })
                        else void signIn()
                      }}
                    >
                      {isQrDrive ? (
                        <QrCode className="size-3.5" aria-hidden="true" />
                      ) : (
                        <RefreshCw className="size-3.5" aria-hidden="true" />
                      )}
                      {t('storageDriveReauthorize')}
                    </button>
                  </div>
                ) : scan ? (
                  <div className="flex flex-wrap items-center gap-4" role="status">
                    {scan.qrText ? (
                      <>
                        <div data-theme="light" className="shrink-0 rounded-lg border border-line bg-ground p-2">
                          <QRCodeSVG
                            title={t(kind === 'guangya' ? 'storageDriveScanGuangya' : 'storageDriveScan115')}
                            value={scan.qrText}
                            size={140}
                            marginSize={0}
                          />
                        </div>
                        <div className="flex min-w-0 flex-1 flex-col gap-2">
                          <span className="font-semibold text-[13px] text-ink">
                            {t(
                              kind === 'guangya'
                                ? 'storageDriveScanGuangya'
                                : scanned
                                  ? 'storageDriveConfirm115'
                                  : 'storageDriveScan115',
                            )}
                          </span>
                          <span className="flex items-center gap-1.5 text-[12px] text-ink-3">
                            <LoaderCircle className="size-3.5 motion-safe:animate-spin" aria-hidden="true" />
                            {t('storageDriveSignInPending')}
                          </span>
                        </div>
                      </>
                    ) : null}
                    {scan.verificationUrl ? (
                      <div className="flex min-w-0 flex-1 flex-col gap-2.5">
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <a
                            href={scan.verificationUrl}
                            target="_blank"
                            rel="noreferrer"
                            className="inline-flex items-center gap-1.5 font-semibold text-[13px] text-ink underline underline-offset-4 hover:text-ink-2"
                          >
                            {t(kind === 'mobile' ? 'storageDriveMobileAuthorize' : 'storageDriveBaiduAuthorize')}
                            <ExternalLink className="size-3.5" aria-hidden="true" />
                          </a>
                          {kind === 'mobile' ? (
                            <button
                              type="button"
                              className={adminButtonLightClass}
                              disabled={pending}
                              onClick={finishMobile}
                            >
                              {pending ? (
                                <LoaderCircle className="size-3.5 motion-safe:animate-spin" aria-hidden="true" />
                              ) : null}
                              {t('storageDriveMobileFinish')}
                            </button>
                          ) : (
                            <span className="flex items-center gap-1.5 text-[12px] text-ink-3">
                              <LoaderCircle className="size-3.5 motion-safe:animate-spin" aria-hidden="true" />
                              {t('storageDriveSignInPending')}
                            </span>
                          )}
                        </div>
                        {scan.userCode ? (
                          <strong className="self-start rounded-lg border border-line bg-ground px-3 py-1.5 font-mono text-[16px] text-ink tracking-widest select-all">
                            {scan.userCode}
                          </strong>
                        ) : null}
                      </div>
                    ) : null}
                  </div>
                ) : (
                  <div className="flex flex-wrap items-center justify-between gap-3">
                    <div className="min-w-0 flex-1">
                      <span className="block font-semibold text-[13px] text-ink">
                        {t(isQrDrive ? 'storageDriveAuthCardQrTitle' : 'storageDriveAuthCardTitle')}
                      </span>
                      <span className="mt-0.5 block text-[12px] text-ink-3">
                        {t(isQrDrive ? 'storageDriveAuthCardQrDesc' : 'storageDriveAuthCardDesc')}
                      </span>
                    </div>
                    <button type="button" className={adminButtonLightClass} onClick={signIn} disabled={signInDisabled}>
                      {pending ? (
                        <LoaderCircle className="size-3.5 motion-safe:animate-spin" aria-hidden="true" />
                      ) : isQrDrive ? (
                        <QrCode className="size-3.5" aria-hidden="true" />
                      ) : (
                        <KeyRound className="size-3.5" aria-hidden="true" />
                      )}
                      {t(
                        pending
                          ? 'storageDriveSignInPending'
                          : baiduOpenList
                            ? 'storageDriveBaiduVerify'
                            : 'storageDriveSignIn',
                      )}
                    </button>
                  </div>
                )}
              </div>
            </>
          ) : kind === '123pan' ? (
            <div className="grid gap-3.5 sm:grid-cols-2">
              {field('clientId', 'Client ID', false)}
              {field('clientSecret', 'Client Secret')}
            </div>
          ) : kind === 'pikpak' ? (
            <div className="flex flex-col gap-2">
              {field('personalAccessToken', t('storageDrivePat'))}
              <p className="text-[12px] text-ink-3">{t('storageDriveSessionExpiry')}</p>
            </div>
          ) : (
            <p className="text-[13px] text-ink-3">{t('storageDriveUnavailable')}</p>
          )}

          {isCookieCloudDrive(kind) ? (
            <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-line bg-glass/50 px-3.5 py-2.5 text-[12px]">
              {cookieCloudDetected ? (
                <DotLabel tone="ok">{t('storageDriveCookieCloudShareReady')}</DotLabel>
              ) : (
                <span className="text-ink-3">{t('storageDriveCookieCloudShareHint')}</span>
              )}
              {onOpenCookieCloud && !cookieCloudDetected ? (
                <button
                  type="button"
                  onClick={onOpenCookieCloud}
                  className="font-semibold text-[12px] text-ink underline underline-offset-4 hover:text-ink-2"
                >
                  {t('cookieCloudConfigure')}
                </button>
              ) : null}
            </div>
          ) : null}
        </>
      )}

      {failure || error ? (
        <p
          id={`${idPrefix}-error`}
          className="rounded-xl border border-danger/30 bg-danger/10 px-3.5 py-2.5 text-[12px] text-danger"
          role="alert"
        >
          {failure || error}
        </p>
      ) : null}
    </div>
  )
}
