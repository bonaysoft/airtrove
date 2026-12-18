import { type DeviceDriveKind, isDeviceDrive, type SessionDriveKind } from '@shared/types/storage'
import { LoaderCircle } from 'lucide-react'
import { QRCodeSVG } from 'qrcode.react'
import { useEffect, useId, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { Input } from '@/components/ui/input'
import { checkDriveSignIn, type DriveSignIn, startDriveSignIn } from '@/lib/api'
import { adminButtonClass } from './admin-ui'
import { ProviderGuideCard } from './provider-guide-card'
import type { DriveFieldsState } from './storage-presets'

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
  onChange: (patch: Partial<DriveFieldsState>) => void
  editing?: boolean
  error?: string
}

export function DriveFields({ kind, value, onChange, editing, error }: FieldProps) {
  const { t } = useTranslation()
  const idPrefix = useId()
  const device = isDeviceDrive(kind)
  const relay = kind === 'quark' && value.openListAccess !== undefined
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

  async function signIn() {
    if (!isDeviceDrive(kind)) return
    const id = ++run.current
    setFailure('')
    setPending(true)
    setScanned(false)
    try {
      if (relay) {
        const result = await checkDriveSignIn({
          kind: 'quark',
          source: 'openlist',
          clientId: value.clientId.trim(),
          clientSecret: value.clientSecret.trim(),
          accessToken: value.openListAccess?.trim() ?? '',
          refreshToken: value.openListRefresh?.trim() ?? '',
        })
        if (id !== run.current) return
        if (result.status === 'authorized')
          onChange({ driveAuthorization: result.authorization, openListAccess: '', openListRefresh: '' })
        else setFailure(t('storageQuarkRelayFailed'))
        return
      }
      const result = await startDriveSignIn({
        kind,
        clientId: value.clientId.trim(),
        ...(kind === 'mobile' ? { appKey: value.appKey.trim(), clientSecret: value.clientSecret.trim() } : {}),
        ...(kind === 'baidu' || kind === 'quark' ? { clientSecret: value.clientSecret.trim() } : {}),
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
      if (id === run.current) setFailure(t(relay ? 'storageQuarkRelayFailed' : 'storageDriveSignInFailed'))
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
      if (id === run.current) setFailure(t('storageDriveSignInFailed'))
    } finally {
      if (id === run.current) {
        setPending(false)
        setScan(null)
      }
    }
  }
  const field = (key: keyof DriveFieldsState, label: string, secret = true) => (
    <label key={key} htmlFor={`${idPrefix}-${key}`} className="grid gap-1.5 font-semibold text-[13px] text-ink">
      {label}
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
  return (
    <div className="grid gap-3.5">
      <ProviderGuideCard id={kind} />
      {device ? (
        <>
          {kind === 'quark' ? (
            <label className="flex items-center gap-2 text-sm">
              <input
                type="checkbox"
                checked={relay}
                onChange={(e) => {
                  const empty = e.target.checked ? '' : undefined
                  change({ clientId: '', clientSecret: '', openListAccess: empty, openListRefresh: empty })
                }}
              />
              {t('storageQuarkRelay')}
            </label>
          ) : null}
          {relay ? <p className="text-[12px] text-ink-2">{t('storageQuarkRelayHelp')}</p> : null}
          {field('clientId', relay ? 'App ID' : clientIdLabels[kind], false)}
          {kind === 'quark' ? field('clientSecret', 'Sign Key') : null}
          {relay && !value.driveAuthorization ? (
            <>
              {field('openListAccess', 'Access Token')}
              {field('openListRefresh', 'Refresh Token')}
            </>
          ) : null}
          {kind === 'mobile' ? field('appKey', 'App Key') : null}
          {kind === 'baidu' || kind === 'mobile' ? field('clientSecret', 'Secret Key') : null}
          {value.driveAuthorization ? (
            <p className="text-[13px] text-ready" role="status">
              {t('storageDriveLinked')}
            </p>
          ) : (
            <button
              type="button"
              className={`${adminButtonClass} justify-self-start`}
              onClick={signIn}
              disabled={
                pending ||
                (relay && (!value.openListAccess?.trim() || !value.openListRefresh?.trim())) ||
                (kind === 'mobile' && (!value.appKey.trim() || !value.clientSecret.trim())) ||
                !value.clientId.trim() ||
                ((kind === 'baidu' || kind === 'quark') && !value.clientSecret.trim())
              }
            >
              {pending ? <LoaderCircle className="size-4 motion-safe:animate-spin" aria-hidden="true" /> : null}
              {t(pending ? 'storageDriveSignInPending' : relay ? 'storageQuarkVerify' : 'storageDriveSignIn')}
            </button>
          )}
          {scan ? (
            <div
              className="grid justify-items-center gap-2 rounded-xl bg-glass p-3 text-[13px] text-ink-2"
              role="status"
            >
              {scan.qrText ? (
                <>
                  <QRCodeSVG
                    title={t(kind === 'guangya' ? 'storageDriveScanGuangya' : 'storageDriveScan115')}
                    value={scan.qrText}
                    size={176}
                    marginSize={4}
                  />
                  <span>
                    {t(
                      kind === 'guangya'
                        ? 'storageDriveScanGuangya'
                        : scanned
                          ? 'storageDriveConfirm115'
                          : 'storageDriveScan115',
                    )}
                  </span>
                </>
              ) : null}
              {scan.verificationUrl ? (
                <>
                  <a href={scan.verificationUrl} target="_blank" rel="noreferrer" className="text-ink underline">
                    {t(
                      kind === 'quark'
                        ? 'storageDriveQuarkAuthorize'
                        : kind === 'mobile'
                          ? 'storageDriveMobileAuthorize'
                          : 'storageDriveBaiduAuthorize',
                    )}
                  </a>
                  {kind === 'mobile' ? (
                    <button type="button" className={adminButtonClass} disabled={pending} onClick={finishMobile}>
                      {t('storageDriveMobileFinish')}
                    </button>
                  ) : null}
                  <strong className="select-all font-mono text-ink text-lg tracking-widest">{scan.userCode}</strong>
                </>
              ) : null}
            </div>
          ) : null}
        </>
      ) : kind === '123pan' ? (
        <>
          {field('clientId', 'Client ID', false)}
          {field('clientSecret', 'Client Secret')}
        </>
      ) : kind === 'pikpak' ? (
        <>
          {field('personalAccessToken', t('storageDrivePat'))}
          <p className="text-[12px] text-ink-3">{t('storageDriveSessionExpiry')}</p>
        </>
      ) : (
        <p>{t('storageDriveUnavailable')}</p>
      )}
      {failure || error ? (
        <p id={`${idPrefix}-error`} className="text-danger text-sm" role="alert">
          {failure || error}
        </p>
      ) : null}
    </div>
  )
}
