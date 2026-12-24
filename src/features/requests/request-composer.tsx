import type { RequestKind } from '@shared/types/common'
import { Inbox, LoaderCircle } from 'lucide-react'
import type { ReactNode } from 'react'
import { createContext, useCallback, useContext, useMemo, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { toast } from 'sonner'
import { useGlobalSearchPalette } from '@/app/app-shell/global-search'
import { GetSeriesDialog } from '@/features/requests/get-series-dialog'
import { useCreateRequest } from '@/shared/lib/hooks/use-request-queries'
import { cn } from '@/shared/lib/utils'
import { Button } from '@/shared/ui/button'
import { quotaRefusal, requestFailureMessage } from './request-status'

export interface RequestTarget {
  mediaKey: string
  kind: RequestKind
  title: string
  seasonNumber?: number
}

interface RequestComposerValue {
  requestItem: (target: RequestTarget, options?: { inline?: boolean; onSuccess?: () => void }) => void
  refusalFor: (target: Pick<RequestTarget, 'mediaKey' | 'seasonNumber'>) => string | null
  openRequestPicker: () => void
  pending: boolean
}

const RequestComposerContext = createContext<RequestComposerValue | null>(null)

export function RequestComposerProvider({ children }: { children: ReactNode }) {
  const { t, i18n } = useTranslation()
  const { openPicker } = useGlobalSearchPalette()
  const create = useCreateRequest()
  const [seriesTarget, setSeriesTarget] = useState<RequestTarget | null>(null)
  const [refusal, setRefusal] = useState<{ key: string; message: string } | null>(null)

  const submit = useCallback(
    (target: RequestTarget, inline: boolean, onSuccess?: () => void) => {
      setRefusal(null)
      create.mutate(
        {
          mediaKey: target.mediaKey,
          seasonNumber: target.seasonNumber,
        },
        {
          onSuccess: () => {
            toast.success(t('requestSubmitted', { title: target.title }))
            onSuccess?.()
          },
          onError: (error) => {
            const quota = quotaRefusal(error, t, i18n.language)
            if (quota && inline) {
              setRefusal({ key: targetKey(target), message: quota })
              return
            }
            toast.error(requestFailureMessage(error, t, i18n.language))
          },
        },
      )
    },
    [create, t, i18n.language],
  )

  const requestItem = useCallback(
    (target: RequestTarget, options?: { inline?: boolean; onSuccess?: () => void }) => {
      if (target.kind === 'tv' && target.seasonNumber === undefined) {
        setSeriesTarget(target)
        return
      }
      submit(target, Boolean(options?.inline), options?.onSuccess)
    },
    [submit],
  )

  const refusalFor = useCallback(
    (target: Pick<RequestTarget, 'mediaKey' | 'seasonNumber'>) =>
      refusal && refusal.key === targetKey(target) ? refusal.message : null,
    [refusal],
  )

  const openRequestPicker = useCallback(
    () => openPicker({ onPick: (target: RequestTarget) => requestItem(target) }),
    [openPicker, requestItem],
  )

  const value = useMemo(
    () => ({ requestItem, refusalFor, openRequestPicker, pending: create.isPending }),
    [requestItem, refusalFor, openRequestPicker, create.isPending],
  )

  return (
    <RequestComposerContext.Provider value={value}>
      {children}
      <GetSeriesDialog target={seriesTarget} onClose={() => setSeriesTarget(null)} />
    </RequestComposerContext.Provider>
  )
}

function targetKey(target: Pick<RequestTarget, 'mediaKey' | 'seasonNumber'>): string {
  return `${target.mediaKey}#${target.seasonNumber ?? ''}`
}

export function RequestRefusal({ message, className }: { message: string | null; className?: string }) {
  if (!message) return null
  return (
    <p role="alert" className={cn('text-[13px] text-danger leading-snug', className)}>
      {message}
    </p>
  )
}

export function useRequestComposer() {
  const context = useContext(RequestComposerContext)
  if (!context) throw new Error('RequestComposerProvider is missing.')
  return context
}

export function RequestButton({
  target,
  className,
  variant = 'outline',
}: {
  target: RequestTarget
  className?: string
  variant?: 'outline' | 'secondary'
}) {
  const { t } = useTranslation()
  const { requestItem, pending } = useRequestComposer()
  return (
    <Button
      type="button"
      variant={variant}
      size="lg"
      className={cn('rounded-full', className)}
      disabled={pending}
      onClick={() => requestItem(target)}
    >
      {pending ? (
        <LoaderCircle data-icon="inline-start" className="animate-spin" />
      ) : (
        <Inbox data-icon="inline-start" />
      )}
      {target.kind === 'tv' && target.seasonNumber !== undefined ? t('requestSeason') : t('request')}
    </Button>
  )
}
