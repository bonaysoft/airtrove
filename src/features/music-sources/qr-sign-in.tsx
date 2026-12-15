import { useMutation, useQuery } from '@tanstack/react-query'
import { LoaderCircle } from 'lucide-react'
import { QRCodeSVG } from 'qrcode.react'
import { useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { Button } from '@/components/ui/button'
import type { MusicSignInApi, MusicSignInStep } from '@/features/music-sign-in/netease'

export function QrSignIn({
  api,
  active,
  onConnected,
  description,
}: {
  api: MusicSignInApi
  active: boolean
  onConnected: () => Promise<void>
  description: string
}) {
  const { t } = useTranslation()
  const [started, setStarted] = useState<MusicSignInStep | null>(null)
  const attemptId = started?.attempt.id
  const start = useMutation({ mutationFn: () => api.start('qr'), onSuccess: setStarted })
  const poll = useQuery({
    queryKey: ['music-sign-in', api.key, attemptId],
    queryFn: () => {
      if (!attemptId) throw new Error('The sign-in attempt is missing.')
      return api.get(attemptId)
    },
    enabled: Boolean(active && attemptId && started?.attempt.status === 'pending'),
    refetchInterval: (query) => (query.state.data?.attempt.status === 'pending' ? 2000 : false),
  })
  const step = poll.data ?? started
  useEffect(() => {
    if (!active || !started || !step?.done) return
    setStarted(null)
    void onConnected()
  }, [active, onConnected, started, step?.done])
  const challenge = step?.attempt.challenge
  const showQr = step?.attempt.status === 'pending' && challenge?.type === 'qr'
  const expired = step?.attempt.status === 'expired'
  const failed = step?.attempt.status === 'failed'
  const error = start.error ?? poll.error

  return (
    <div className="flex flex-col items-center gap-4 py-2 text-center">
      <p className="text-muted-foreground text-sm">{description}</p>
      {showQr && (
        <>
          <div data-theme="dark" className="rounded-xl bg-ink p-4">
            {challenge.format === 'image' ? (
              <img src={challenge.url} alt={t('qrCodeLogin')} referrerPolicy="no-referrer" width={196} height={196} />
            ) : (
              <QRCodeSVG value={challenge.url} size={196} />
            )}
          </div>
          <p aria-live="polite" className="text-muted-foreground text-sm">
            {t(challenge.progress === 'waiting_confirmation' ? 'waitingForConfirmation' : 'waitingForScan')}
          </p>
        </>
      )}
      {expired ? <p className="text-destructive text-sm">{t('qrCodeExpired')}</p> : null}
      {failed ? (
        <p role="alert" className="text-destructive text-sm">
          {t('qrSignInFailed')}
        </p>
      ) : null}
      {error ? <p className="text-destructive text-sm">{error.message}</p> : null}
      {!showQr || error ? (
        <Button
          type="button"
          disabled={start.isPending}
          onClick={() => {
            setStarted(null)
            start.mutate()
          }}
        >
          {start.isPending ? <LoaderCircle data-icon="inline-start" className="animate-spin" /> : null}
          {t(expired || failed || error ? 'tryAgain' : 'startQrLogin')}
        </Button>
      ) : null}
    </div>
  )
}
