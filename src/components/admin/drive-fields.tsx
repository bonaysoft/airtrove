import { isDeviceDrive, type SessionDriveKind } from '@shared/types/storage'
import { LoaderCircle } from 'lucide-react'
import { QRCodeSVG } from 'qrcode.react'
import { useEffect, useId, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { Input } from '@/components/ui/input'
import { checkDriveSignIn, type DriveSignIn, startDriveSignIn } from '@/lib/api'
import { adminButtonClass } from './admin-ui'
import { type DriveFieldsState, usesDriveCookie } from './storage-presets'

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
      const result = await startDriveSignIn({
        kind,
        clientId: value.clientId.trim(),
        ...(kind === 'baidu' ? { clientSecret: value.clientSecret.trim() } : {}),
      })
      if (id !== run.current) return
      setScan(result)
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
      if (id === run.current) setFailure(t('storageDriveSignInFailed'))
    } finally {
      if (id === run.current) {
        setPending(false)
        setScan(null)
      }
    }
  }
  const cookie = usesDriveCookie(kind)
  const fields: Array<[keyof DriveFieldsState, string]> =
    kind === 'xunlei'
      ? [
          ['driveSession', 'access_token'],
          ['driveDeviceId', 'device_id'],
          ['driveCaptchaToken', 'captcha_token'],
        ]
      : [['driveSession', cookie ? 'Cookie' : kind === 'pikpak' ? t('storageDrivePat') : 'Authorization']]
  const hint = cookie
    ? 'storageDriveCookieHint'
    : kind === 'pikpak'
      ? 'storageDrivePatHint'
      : kind === 'xunlei'
        ? 'storageDriveXunleiHint'
        : 'storageDriveHeaderHint'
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
        value={value[key]}
        placeholder={editing ? t('leaveBlankToKeep') : undefined}
        onChange={(event) => change({ [key]: event.target.value })}
      />
    </label>
  )
  return (
    <div className="grid gap-3.5">
      {device ? (
        <>
          <p className="text-[13px] text-ink-2">
            {t(kind === '115' ? 'storageDrive115Setup' : 'storageDriveBaiduSetup')}
          </p>
          {field('clientId', kind === '115' ? 'App ID' : 'API Key', false)}
          {kind === 'baidu' ? field('clientSecret', 'Secret Key') : null}
          {value.driveAuthorization ? (
            <p className="text-[13px] text-ready" role="status">
              {t('storageDriveLinked')}
            </p>
          ) : (
            <button
              type="button"
              className={`${adminButtonClass} justify-self-start`}
              onClick={signIn}
              disabled={pending || !value.clientId.trim() || (kind === 'baidu' && !value.clientSecret.trim())}
            >
              {pending ? <LoaderCircle className="size-4 motion-safe:animate-spin" aria-hidden="true" /> : null}
              {t(pending ? 'storageDriveSignInPending' : 'storageDriveSignIn')}
            </button>
          )}
          {scan ? (
            <div
              className="grid justify-items-center gap-2 rounded-xl bg-glass p-3 text-[13px] text-ink-2"
              role="status"
            >
              {scan.qrText ? (
                <>
                  <QRCodeSVG title={t('storageDriveScan115')} value={scan.qrText} size={176} marginSize={4} />
                  <span>{t(scanned ? 'storageDriveConfirm115' : 'storageDriveScan115')}</span>
                </>
              ) : null}
              {scan.verificationUrl ? (
                <>
                  <a href={scan.verificationUrl} target="_blank" rel="noreferrer" className="text-ink underline">
                    {t('storageDriveBaiduAuthorize')}
                  </a>
                  <strong className="select-all font-mono text-ink text-lg tracking-widest">{scan.userCode}</strong>
                </>
              ) : null}
            </div>
          ) : null}
          <details className="text-[13px] text-ink-2">
            <summary className="cursor-pointer">{t('storageDriveOptionalSession')}</summary>
            <p className="my-2 text-ink-3">{t('storageDriveOptionalCookieHint')}</p>
            <label htmlFor={`${idPrefix}-cookie`} className="grid gap-1.5">
              Cookie
              <Input
                id={`${idPrefix}-cookie`}
                name="webCookie"
                spellCheck={false}
                type="password"
                autoComplete="new-password"
                value={value.driveSession}
                onChange={(e) => onChange({ driveSession: e.target.value })}
              />
            </label>
          </details>
        </>
      ) : (
        <>
          <p className="text-[13px] text-ink-2">{t(hint)}</p>
          {fields.map(([key, label]) => field(key, label))}
          <p className="text-[12px] text-ink-3">{t('storageDriveSessionExpiry')}</p>
        </>
      )}
      {failure || error ? (
        <p id={`${idPrefix}-error`} className="text-danger text-sm" role="alert">
          {failure || error}
        </p>
      ) : null}
    </div>
  )
}

export function AliyunShareSession({ value, onChange }: { value: string; onChange: (value: string) => void }) {
  const { t } = useTranslation()
  const id = useId()
  return (
    <details className="text-[13px] text-ink-2">
      <summary className="cursor-pointer">{t('storageDriveOptionalSession')}</summary>
      <p className="my-2 break-words text-ink-3">{t('storageDriveAliyunShareHint')}</p>
      <label htmlFor={id} className="grid gap-1.5">
        access_token
        <Input
          id={id}
          name="webAccessToken"
          spellCheck={false}
          type="password"
          autoComplete="new-password"
          value={value}
          onChange={(e) => onChange(e.target.value)}
        />
      </label>
    </details>
  )
}
