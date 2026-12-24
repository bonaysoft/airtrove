import type { InstanceClaim } from '@shared/types/platform'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import dayjs from 'dayjs'
import { useCallback, useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { toast } from 'sonner'
import { adminButtonLightClass } from '@/features/admin/admin-ui'
import { ApiError, startLicenseClaim, syncLicense } from '@/shared/api'
import { queryKeys } from '@/shared/lib/query-keys'

const CLAIM_POLL_MS = 5_000

export function useLicenseRefresh() {
  const queryClient = useQueryClient()
  return useCallback(async () => {
    await Promise.all(
      [queryKeys.edition, queryKeys.license, queryKeys.downloaders, queryKeys.onboarding].map((queryKey) =>
        queryClient.invalidateQueries({ queryKey }),
      ),
    )
  }, [queryClient])
}

export function useLicenseSync() {
  const { t } = useTranslation()
  const refresh = useLicenseRefresh()
  return useMutation({
    mutationFn: syncLicense,
    onSuccess: async () => {
      await refresh()
      toast.success(t('licenseSynced'))
    },
    onError: () => toast.error(t('licenseSyncFailed')),
  })
}

export function useCloudClaim(connected: boolean) {
  const { t } = useTranslation()
  const refresh = useLicenseRefresh()
  const [claim, setClaim] = useState<InstanceClaim | null>(null)
  const start = useMutation({
    mutationFn: startLicenseClaim,
    onSuccess: setClaim,
    onError: async (failure) => {
      if (failure instanceof ApiError && failure.problemType === 'instance-claimed') {
        await refresh()
        toast.info(t('cloudAccountAlready'))
        return
      }
      toast.error(t('cloudAccountConnectFailed'))
    },
  })

  useEffect(() => {
    if (connected) setClaim(null)
  }, [connected])

  return { claim, clearClaim: () => setClaim(null), start }
}

export function PendingClaim({ claim, onRestart }: { claim: InstanceClaim; onRestart: () => void }) {
  const { t } = useTranslation()
  const refresh = useLicenseRefresh()
  const [expired, setExpired] = useState(() => Date.parse(claim.expiresAt) <= Date.now())
  useEffect(() => {
    const left = Date.parse(claim.expiresAt) - Date.now()
    const timer = setTimeout(() => setExpired(true), Math.max(0, left))
    return () => clearTimeout(timer)
  }, [claim.expiresAt])
  const polled = useQuery({
    queryKey: queryKeys.licenseClaim(claim.userCode),
    queryFn: syncLicense,
    enabled: !expired,
    refetchInterval: CLAIM_POLL_MS,
    refetchIntervalInBackground: true,
  })
  const connected = polled.data?.account?.name
  useEffect(() => {
    if (!connected) return
    toast.success(t('cloudAccountConnected', { name: connected }))
    void refresh()
  }, [connected, refresh, t])

  if (expired) {
    return (
      <div className="mx-[18px] mt-3 flex flex-wrap items-center gap-3 rounded-xl bg-glass p-3.5">
        <p className="flex-1 text-[13px] text-ink-2">{t('cloudAccountExpired')}</p>
        <button type="button" className={adminButtonLightClass} onClick={onRestart}>
          {t('cloudAccountConnect')}
        </button>
      </div>
    )
  }
  return (
    <div className="mx-[18px] mt-3 flex flex-wrap items-center gap-x-5 gap-y-3 rounded-xl bg-glass p-3.5">
      <output
        aria-label={t('cloudAccountCodeLead')}
        className="font-bold font-mono text-[22px] text-ink tracking-[0.14em]"
      >
        {claim.userCode}
      </output>
      <div className="min-w-[200px] flex-1">
        <p className="text-[13px] text-ink-2">{t('cloudAccountCodeLead')}</p>
        <p className="mt-0.5 text-[12px] text-ink-3">
          {t('cloudAccountCodeValid', { time: dayjs(claim.expiresAt).format('HH:mm') })}
        </p>
      </div>
      <a href={claim.verificationUriComplete} target="_blank" rel="noreferrer" className={adminButtonLightClass}>
        {t('cloudAccountApprove')}
      </a>
    </div>
  )
}
