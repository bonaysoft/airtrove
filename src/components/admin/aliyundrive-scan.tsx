import { LoaderCircle, QrCode, RefreshCw } from 'lucide-react'
import { useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { adminButtonClass, adminButtonLightClass, DotLabel } from '@/components/admin/admin-ui'
import { checkAliyunDriveScan, startAliyunDriveScan } from '@/lib/api'

const POLL_INTERVAL_MS = 2000

type ScanState =
  | { phase: 'idle' }
  | { phase: 'starting' }
  | { phase: 'showing'; qrCodeUrl: string; scanned: boolean }
  | { phase: 'failed'; message: string }

export function AliyunDriveScanCard({
  relay,
  authorizedAccount,
  authorized,
  onAuthorized,
  onRestart,
}: {
  relay: string
  authorized: boolean
  authorizedAccount: string | null
  onAuthorized: (result: { authorization: string; account: string | null }) => void
  onRestart?: () => void
}) {
  const { t } = useTranslation()
  const [state, setState] = useState<ScanState>({ phase: 'idle' })
  const run = useRef(0)

  useEffect(
    () => () => {
      run.current += 1
    },
    [],
  )

  async function start() {
    run.current += 1
    const current = run.current
    onRestart?.()
    setState({ phase: 'starting' })
    try {
      const started = await startAliyunDriveScan({ relay: relay.trim() })
      if (current !== run.current) return
      setState({ phase: 'showing', qrCodeUrl: started.qrCodeUrl, scanned: false })
      while (current === run.current) {
        const checked = await checkAliyunDriveScan({ scan: started.scan })
        if (current !== run.current) return
        if (checked.status === 'authorized') {
          run.current += 1
          setState({ phase: 'idle' })
          onAuthorized({ authorization: checked.authorization, account: checked.account })
          return
        }
        setState({ phase: 'showing', qrCodeUrl: started.qrCodeUrl, scanned: checked.status === 'scanned' })
        await new Promise((resolve) => setTimeout(resolve, POLL_INTERVAL_MS))
      }
    } catch (error) {
      if (current !== run.current) return
      setState({ phase: 'failed', message: error instanceof Error ? error.message : t('storageHealthCheckFailed') })
    }
  }

  return (
    <div className="flex flex-col gap-2.5 rounded-xl border border-line bg-glass p-3.5">
      {authorized && state.phase === 'idle' ? (
        <div className="flex flex-wrap items-center justify-between gap-2">
          <DotLabel tone="ok">
            {authorizedAccount
              ? t('storageWizardAuthorizedAs', { account: authorizedAccount })
              : t('storageWizardAuthorized')}
          </DotLabel>
          <button type="button" onClick={start} className={adminButtonClass}>
            <QrCode className="size-3.5" aria-hidden="true" />
            {t('storageAliyunDriveScanAgain')}
          </button>
        </div>
      ) : state.phase === 'showing' ? (
        <div className="flex flex-wrap items-center gap-4">
          <img
            src={state.qrCodeUrl}
            alt={t('storageAliyunDriveScanCode')}
            className="size-36 rounded-lg border border-line bg-white p-1.5"
          />
          <div className="flex min-w-0 flex-1 flex-col gap-2">
            <span className="font-semibold text-[13px] text-ink">
              {state.scanned ? t('storageAliyunDriveScanConfirm') : t('storageAliyunDriveScanWaiting')}
            </span>
            <span className="flex items-center gap-1.5 text-[12px] text-ink-3">
              <LoaderCircle className="size-3.5 animate-spin" aria-hidden="true" />
              {t('storageAliyunDriveScanChecking')}
            </span>
          </div>
        </div>
      ) : (
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="min-w-0">
            <span className="block font-semibold text-[13px] text-ink">{t('storageAliyunDriveScanTitle')}</span>
            <span className="block text-[12px] text-ink-3">{t('storageAliyunDriveScanDesc')}</span>
          </div>
          <button
            type="button"
            onClick={start}
            disabled={state.phase === 'starting' || !relay.trim()}
            className={adminButtonLightClass}
          >
            {state.phase === 'starting' ? (
              <LoaderCircle className="size-3.5 animate-spin" aria-hidden="true" />
            ) : state.phase === 'failed' ? (
              <RefreshCw className="size-3.5" aria-hidden="true" />
            ) : (
              <QrCode className="size-3.5" aria-hidden="true" />
            )}
            {t('storageAliyunDriveScanShow')}
          </button>
        </div>
      )}
      {state.phase === 'failed' ? <p className="text-[12px] text-danger">{state.message}</p> : null}
    </div>
  )
}
