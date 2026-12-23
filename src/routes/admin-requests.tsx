import type { RequestSummary } from '@shared/types/requests'
import dayjs from 'dayjs'
import { Check, History, LoaderCircle, Search } from 'lucide-react'
import { type FormEvent, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { useSearchParams } from 'react-router'
import { toast } from 'sonner'
import { PageHeader, SegmentedControl } from '@/components/app-shell/page-header'
import { DownloaderMissingNotice } from '@/components/downloads/downloader-missing-notice'
import {
  RetryRequestButton,
  requestButtonClass,
  requestButtonLight,
  requestButtonQuiet,
} from '@/components/requests/request-actions'
import { RequestAttemptsDialog } from '@/components/requests/request-attempts-dialog'
import { canSearchRequestReleases, RequestReleaseDialog } from '@/components/requests/request-release-dialog'
import {
  dateLocale,
  fulfilmentReason,
  needsDownloader,
  requestBookFormat,
  requestLine,
  requestScope,
} from '@/components/requests/request-status'
import { Button } from '@/components/ui/button'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'
import { Empty, EmptyHeader, EmptyTitle } from '@/components/ui/empty'
import { Label } from '@/components/ui/label'
import { Skeleton } from '@/components/ui/skeleton'
import { Textarea } from '@/components/ui/textarea'
import {
  type ApprovalTab,
  approvalTabFilters,
  approvalTabs,
  useApproveRequest,
  useRejectRequest,
  useRequests,
} from '@/hooks/use-request-queries'
import { cn } from '@/lib/utils'

export function AdminRequestsPage() {
  const { t } = useTranslation()
  const [searchParams, setSearchParams] = useSearchParams()
  const tab = approvalTabs.find((value) => value === searchParams.get('tab')) ?? 'pending'
  const requests = useRequests(approvalTabFilters[tab])
  const counts = requests.data?.pages[0]?.counts
  const items = requests.data?.pages.flatMap((page) => page.items) ?? []
  const [rejecting, setRejecting] = useState<RequestSummary | null>(null)
  const pickingId = searchParams.get('pick')
  const picking = items.find((item) => item.id === pickingId) ?? null
  const inspecting = items.find((item) => item.id === searchParams.get('attempts')) ?? null

  function setParam(key: string, value: string | null) {
    const params = new URLSearchParams(searchParams)
    if (value === null) params.delete(key)
    else params.set(key, value)
    setSearchParams(params)
  }

  return (
    <>
      <PageHeader
        title={t('navAdminRequests')}
        toolbar={
          <SegmentedControl
            label={t('requestsTabs')}
            value={tab}
            options={approvalTabs.map((value) => ({
              value,
              label: t(`approvalsTab_${value}`),
              count: value === 'all' ? undefined : counts?.[value],
            }))}
            onValueChange={(value: ApprovalTab) => setParam('tab', value === 'pending' ? null : value)}
          />
        }
      />
      <main className="mx-auto w-full min-w-0 max-w-[1180px] px-4 pt-4 pb-14 sm:px-6 lg:px-8">
        {requests.error ? (
          <p role="alert" className="text-danger text-sm">
            {requests.error instanceof Error ? requests.error.message : t('requestsLoadFailed')}
          </p>
        ) : null}
        {items.some(needsDownloader) ? <DownloaderMissingNotice className="mb-6" /> : null}
        {requests.isLoading ? <Skeleton className="h-48 rounded-[14px]" /> : null}
        {!requests.isLoading && !requests.error && items.length === 0 ? (
          <Empty className="py-16">
            <EmptyHeader>
              <EmptyTitle>{t(`approvalsEmpty_${tab}`)}</EmptyTitle>
            </EmptyHeader>
          </Empty>
        ) : null}
        {items.length > 0 ? (
          <div className="overflow-hidden rounded-[14px] bg-glass">
            <table className="w-full border-collapse text-[14px]">
              <thead>
                <tr className="text-left font-semibold text-[12px] text-ink-3">
                  <th className="w-[54px] px-[18px] py-3" />
                  <th className="px-[18px] py-3 font-semibold">{t('approvalsColumnRequest')}</th>
                  <th className="px-[18px] py-3 font-semibold">{t('approvalsColumnRequester')}</th>
                  <th className="px-[18px] py-3 font-semibold">
                    {tab === 'attention'
                      ? t('approvalsColumnReason')
                      : tab === 'all'
                        ? t('approvalsColumnStatus')
                        : null}
                  </th>
                  <th className="px-[18px] py-3" />
                </tr>
              </thead>
              <tbody>
                {items.map((item) => (
                  <ApprovalRow
                    key={item.id}
                    request={item}
                    tab={tab}
                    onReject={() => setRejecting(item)}
                    onPick={() => setParam('pick', item.id)}
                    onInspect={() => setParam('attempts', item.id)}
                  />
                ))}
              </tbody>
            </table>
          </div>
        ) : null}
      </main>
      <RejectDialog request={rejecting} onClose={() => setRejecting(null)} />
      {picking && canSearchRequestReleases(picking) ? (
        <RequestReleaseDialog request={picking} onClose={() => setParam('pick', null)} />
      ) : null}
      {inspecting ? <RequestAttemptsDialog request={inspecting} onClose={() => setParam('attempts', null)} /> : null}
    </>
  )
}

function ApprovalRow({
  request,
  tab,
  onReject,
  onPick,
  onInspect,
}: {
  request: RequestSummary
  tab: ApprovalTab
  onReject: () => void
  onPick: () => void
  onInspect: () => void
}) {
  const { t, i18n } = useTranslation()
  const approve = useApproveRequest()
  const scope = requestScope(request, t)
  const format = requestBookFormat(request, t)
  const attention = request.stage === 'waiting' || request.stage === 'failed'
  return (
    <tr aria-label={request.title} className="border-line border-t">
      <td className="px-[18px] py-3 align-middle">
        <span
          aria-hidden="true"
          className={cn(
            'block w-9 rounded-[5px] bg-center bg-cover bg-ground-raise',
            request.kind === 'music' ? 'h-9' : 'h-[54px]',
          )}
          style={request.imageUrl ? { backgroundImage: `url("${request.imageUrl}")` } : undefined}
        />
      </td>
      <td className="px-[18px] py-3 align-middle">
        <b className="font-semibold text-ink">{request.title}</b>
        {scope ? <span className="ml-1.5 text-ink-3">{scope}</span> : null}
        {format ? <span className="ml-1.5 text-ink-3">{format}</span> : null}
        {request.subscriptionId ? <span className="ml-1.5 text-ink-3">· {t('requestFollowing')}</span> : null}
        <div className="mt-[3px] text-[12px] text-ink-3">
          {dayjs(request.createdAt).locale(dateLocale(i18n.language)).fromNow()}
        </div>
      </td>
      <td className="px-[18px] py-3 align-middle">
        <span className="inline-flex items-center gap-2">
          <span
            aria-hidden="true"
            className="grid size-6 place-items-center rounded-full bg-glass-hover font-bold text-[11px] text-ink"
          >
            {request.requester.name.trim().slice(0, 1).toUpperCase()}
          </span>
          {request.requester.name}
        </span>
      </td>
      <td className="px-[18px] py-3 align-middle">
        {tab === 'attention' || (tab === 'all' && attention) ? (
          <span className="text-danger">{fulfilmentReason(request, t)}</span>
        ) : tab === 'all' ? (
          <span className="text-ink-3">{requestLine(request, t, i18n.language)}</span>
        ) : null}
      </td>
      <td className="whitespace-nowrap px-[18px] py-3 text-right align-middle">
        <span className="inline-flex items-center gap-2">
          {request.status === 'pending' ? (
            <>
              <button type="button" className={cn(requestButtonClass, requestButtonQuiet)} onClick={onReject}>
                {t('requestReject')}
              </button>
              <button
                type="button"
                className={cn(requestButtonClass, requestButtonLight)}
                disabled={approve.isPending}
                onClick={() =>
                  approve.mutate(request.id, {
                    onSuccess: () => toast.success(t('requestApproved', { title: request.title })),
                    onError: (error) => toast.error(error instanceof Error ? error.message : t('requestActionFailed')),
                  })
                }
              >
                {approve.isPending ? <LoaderCircle className="animate-spin" /> : <Check aria-hidden="true" />}
                {t('requestApprove')}
              </button>
            </>
          ) : null}
          {request.status === 'approved' || request.status === 'completed' ? (
            <button type="button" className={cn(requestButtonClass, requestButtonQuiet)} onClick={onInspect}>
              <History aria-hidden="true" />
              {t('requestAttempts')}
            </button>
          ) : null}
          {attention ? (
            <>
              {canSearchRequestReleases(request) ? (
                <button type="button" className={cn(requestButtonClass, requestButtonQuiet)} onClick={onPick}>
                  <Search aria-hidden="true" />
                  {t('approvalsSearchByHand')}
                </button>
              ) : null}
              <RetryRequestButton request={request} label={t('approvalsRetry')} />
            </>
          ) : null}
        </span>
      </td>
    </tr>
  )
}

function RejectDialog({ request, onClose }: { request: RequestSummary | null; onClose: () => void }) {
  const { t } = useTranslation()
  const reject = useRejectRequest()
  const [reason, setReason] = useState('')

  function submit(event: FormEvent) {
    event.preventDefault()
    if (!request) return
    reject.mutate(
      { id: request.id, reason: reason.trim() },
      {
        onSuccess: () => {
          toast.success(t('requestRejected', { title: request.title }))
          setReason('')
          onClose()
        },
        onError: (error) => toast.error(error instanceof Error ? error.message : t('requestActionFailed')),
      },
    )
  }

  return (
    <Dialog open={Boolean(request)} onOpenChange={(open) => (open ? null : onClose())}>
      <DialogContent className="sm:max-w-md">
        <form onSubmit={submit} className="grid gap-4">
          <DialogHeader>
            <DialogTitle>{t('requestRejectTitle')}</DialogTitle>
            <DialogDescription>{request?.title}</DialogDescription>
          </DialogHeader>
          <div className="grid gap-2">
            <Label htmlFor="request-rejection-reason">{t('requestRejectReason')}</Label>
            <Textarea
              id="request-rejection-reason"
              value={reason}
              maxLength={500}
              onChange={(event) => setReason(event.target.value)}
              placeholder={t('requestRejectReasonPlaceholder')}
            />
          </div>
          <DialogFooter>
            <Button type="button" variant="outline" onClick={onClose}>
              {t('cancel')}
            </Button>
            <Button type="submit" variant="destructive" disabled={reject.isPending}>
              {reject.isPending ? <LoaderCircle className="animate-spin" /> : null}
              {t('requestReject')}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  )
}
