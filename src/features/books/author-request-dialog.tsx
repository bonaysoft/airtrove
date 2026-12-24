import type { BookFormat } from '@shared/types/library'
import type { RequestSummary } from '@shared/types/requests'
import type { SubscriptionMode } from '@shared/types/subscriptions'
import { Check, Download } from 'lucide-react'
import { useState } from 'react'
import { useTranslation } from 'react-i18next'
import { toast } from 'sonner'
import { BookCover } from '@/features/books/books-chrome'
import { PolicyLine, SeasonOption } from '@/features/requests/get-series-dialog'
import { quotaRefusal, requestFailureMessage } from '@/features/requests/request-status'
import { useCreateRequests, useRequestPolicy } from '@/shared/lib/hooks/use-request-queries'
import { useChangeFollow, useFollow } from '@/shared/lib/hooks/use-subscription-queries'
import { cn } from '@/shared/lib/utils'
import { Dialog, DialogContent, DialogDescription, DialogTitle } from '@/shared/ui/dialog'

export interface AuthorWorkEntry {
  mediaKey: string
  title: string
  coverUrl: string | null
  year: number | null
  heldFormats: BookFormat[]
  requests: RequestSummary[]
}

export function stillToGet(entry: AuthorWorkEntry): boolean {
  return entry.heldFormats.length === 0 && entry.requests.length === 0
}

export function AuthorRequestDialog({
  open,
  author,
  following,
  entries,
  onClose,
}: {
  open: boolean
  author: { followKey: string; name: string; photoUrl: string | null }
  following: SubscriptionMode | null
  entries: AuthorWorkEntry[]
  onClose: () => void
}) {
  return (
    <Dialog open={open} onOpenChange={(next) => (next ? null : onClose())}>
      <DialogContent className="grid-cols-[minmax(0,1fr)] gap-0 overflow-hidden rounded-[18px] border border-line bg-ground-raise p-0 text-ink ring-0 sm:max-w-[560px]">
        {open ? <AuthorRequestForm author={author} following={following} entries={entries} onDone={onClose} /> : null}
      </DialogContent>
    </Dialog>
  )
}

function AuthorRequestForm({
  author,
  following,
  entries,
  onDone,
}: {
  author: { followKey: string; name: string; photoUrl: string | null }
  following: SubscriptionMode | null
  entries: AuthorWorkEntry[]
  onDone: () => void
}) {
  const { t, i18n } = useTranslation()
  const policy = useRequestPolicy()
  const create = useCreateRequests()
  const follow = useFollow()
  const change = useChangeFollow()
  const [autoFollow, setAutoFollow] = useState(following !== 'notify')
  const open = entries.filter(stillToGet)
  const [unticked, setUnticked] = useState<Set<string>>(() => new Set())
  const [failure, setFailure] = useState<{ message: string; quota: boolean } | null>(null)
  const quota = policy.data?.weeklyQuotas?.book
  const quotaUsed = quota !== undefined && quota.remaining === 0
  const chosen = open.filter((entry) => !unticked.has(entry.mediaKey))
  const items = chosen.map((entry) => ({ mediaKey: entry.mediaKey }))
  const allChosen = open.length > 0 && chosen.length === open.length
  const busy = create.isPending || follow.isPending || change.isPending

  const toggle = (mediaKey: string) =>
    setUnticked((now) => {
      const next = new Set(now)
      if (next.has(mediaKey)) next.delete(mediaKey)
      else next.add(mediaKey)
      return next
    })

  const failureReason = (error: unknown) => requestFailureMessage(error, t, i18n.language)

  const submit = async () => {
    setFailure(null)
    const results = await create.mutateAsync(items)
    const failed = results.filter((result) => result.status === 'rejected')
    const madeKeys = new Set(items.filter((_, index) => results[index].status === 'fulfilled').map((i) => i.mediaKey))
    const mode: SubscriptionMode = autoFollow ? 'auto' : 'notify'
    if (madeKeys.size > 0 && mode !== following) {
      const input = { subjectKey: author.followKey, mode, bookFormats: 'both' as const }
      await (following ? change.mutateAsync(input) : follow.mutateAsync(input)).catch(() => undefined)
    }
    if (madeKeys.size > 0) toast.success(t('authorRequestsDone', { name: author.name, count: madeKeys.size }))
    if (failed.length === 0) return onDone()
    const left = new Set(items.filter((_, index) => results[index].status === 'rejected').map((i) => i.mediaKey))
    setUnticked(new Set(open.filter((entry) => !left.has(entry.mediaKey)).map((entry) => entry.mediaKey)))
    const reasons = new Set(failed.map((result) => failureReason(result.reason)))
    setFailure({
      message: [...reasons].join(' '),
      quota: failed.every((result) => quotaRefusal(result.reason, t, i18n.language) !== null),
    })
  }

  return (
    <>
      <header className="flex items-center gap-4 px-6 pt-[22px] pb-[18px] pr-14">
        <span className="size-16 shrink-0 overflow-hidden rounded-full bg-glass">
          {author.photoUrl ? (
            <img
              src={author.photoUrl}
              alt=""
              referrerPolicy="no-referrer"
              className="size-full object-cover object-top"
            />
          ) : null}
        </span>
        <div className="min-w-0">
          <DialogTitle className="font-bold text-[20px] text-ink">{author.name}</DialogTitle>
          <DialogDescription className="mt-1 text-[13px] text-ink-3">{t('authorDialogSubtitle')}</DialogDescription>
        </div>
      </header>

      <div className="px-6 pb-2">
        <h4 className="mt-1.5 mb-2 font-semibold text-[13px] text-ink-3">{t('bookAuthorWorks')}</h4>
        {entries.length === 0 ? (
          <p className="py-3 text-[14px] text-ink-2">{t('authorWorksEmpty')}</p>
        ) : (
          <fieldset className="max-h-[36vh] min-w-0 overflow-y-auto" aria-label={t('bookAuthorWorks')}>
            {open.length > 1 ? (
              <SeasonOption
                className="rounded-b-none border-line border-b"
                label={t('authorAllMissing', { count: open.length })}
                sub=""
                checked={allChosen}
                onToggle={() => setUnticked(allChosen ? new Set(open.map((entry) => entry.mediaKey)) : new Set())}
              />
            ) : null}
            {entries.map((entry) => (
              <BookOption
                key={entry.mediaKey}
                entry={entry}
                checked={!unticked.has(entry.mediaKey)}
                onToggle={() => toggle(entry.mediaKey)}
              />
            ))}
          </fieldset>
        )}
      </div>

      <div className="border-line border-t px-6 py-2">
        <SeasonOption
          label={t('authorAlsoFollow')}
          sub={autoFollow ? '' : t('authorFollowNotifyOnly')}
          checked={autoFollow}
          onToggle={() => setAutoFollow((now) => !now)}
        />
      </div>

      <footer className="flex flex-wrap items-center gap-3 border-line border-t px-6 pt-[18px] pb-[22px]">
        {policy.data && items.length > 0 ? (
          <PolicyLine
            kind="book"
            autoApprove={policy.data.autoApprove}
            quota={quota}
            chosen={items.length}
            quotaLeft={t('bookQuotaLeft', { count: quota?.remaining ?? 0 })}
          />
        ) : null}
        <button
          type="button"
          disabled={busy || items.length === 0 || quotaUsed}
          onClick={() => void submit()}
          className="ml-auto inline-flex h-[46px] items-center gap-2 rounded-xl bg-brand px-5 font-bold text-[16px] text-brand-ink tabular-nums transition hover:brightness-105 disabled:opacity-40"
        >
          <Download className="size-[18px]" strokeWidth={2} aria-hidden="true" />
          {t('authorRequestBooks', { count: chosen.length })}
        </button>
        {failure && !(failure.quota && quotaUsed) ? (
          <p role="alert" className="w-full text-right text-[13px] text-danger leading-snug">
            {failure.message}
          </p>
        ) : null}
      </footer>
    </>
  )
}

function BookOption({ entry, checked, onToggle }: { entry: AuthorWorkEntry; checked: boolean; onToggle: () => void }) {
  const { t } = useTranslation()
  const disabled = !stillToGet(entry)
  const held = entry.heldFormats.length > 0
  return (
    <label className="flex w-full cursor-pointer items-center gap-3 rounded-[11px] px-3.5 py-2 text-left transition-colors hover:bg-glass has-disabled:cursor-default has-disabled:hover:bg-transparent has-focus-visible:outline-2 has-focus-visible:outline-brand">
      <input
        type="checkbox"
        className="sr-only"
        checked={checked && !disabled}
        disabled={disabled}
        onChange={onToggle}
      />
      <span
        className={cn(
          'grid size-5 shrink-0 place-items-center rounded-md border-2 border-ink-3',
          checked && !disabled && 'border-brand bg-brand text-brand-ink',
          disabled && 'opacity-40',
        )}
        aria-hidden="true"
      >
        <Check className={cn('size-3.5', checked && !disabled ? 'opacity-100' : 'opacity-0')} strokeWidth={3} />
      </span>
      <span className={cn('h-10 w-7 shrink-0 overflow-hidden rounded-[3px] bg-glass', disabled && 'opacity-60')}>
        <BookCover url={entry.coverUrl} className="size-full object-cover" />
      </span>
      <b className={cn('min-w-0 truncate font-semibold text-[15px] text-ink', disabled && 'text-ink-3')}>
        {entry.title}
      </b>
      <span
        className={cn(
          'ml-auto shrink-0 text-[13px] text-ink-3 tabular-nums',
          disabled && held && 'text-ready',
          disabled && !held && 'text-in-flight',
        )}
      >
        {disabled ? (held ? t('bookInLibrary') : t('authorBookRequested')) : (entry.year ?? '')}
      </span>
    </label>
  )
}
