import type { InboxMessage } from '@shared/types/notifications'
import { Bell } from 'lucide-react'
import { useEffect, useId, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { useNavigate } from 'react-router'
import { useInbox, useInboxActions } from '@/shared/lib/hooks/use-inbox'
import { usePageTheme } from '@/shared/lib/theme'
import { cn } from '@/shared/lib/utils'

export function InboxBell({ className }: { className?: string }) {
  const { t } = useTranslation()
  const pageTheme = usePageTheme()
  const inbox = useInbox()
  const { markRead, markAllRead } = useInboxActions()
  const navigate = useNavigate()
  const [open, setOpen] = useState(false)
  const panelId = useId()
  const rootRef = useRef<HTMLDivElement | null>(null)
  const pages = inbox.data?.pages ?? []
  const messages = [...new Map(pages.flatMap((page) => page.items).map((message) => [message.id, message])).values()]
  const unread = pages[0]?.unreadCount ?? 0

  useEffect(() => {
    if (!open) return
    const close = (event: MouseEvent | KeyboardEvent) => {
      if (event instanceof KeyboardEvent) {
        if (event.key === 'Escape') setOpen(false)
        return
      }
      if (rootRef.current && !rootRef.current.contains(event.target as Node)) setOpen(false)
    }
    document.addEventListener('mousedown', close)
    document.addEventListener('keydown', close)
    return () => {
      document.removeEventListener('mousedown', close)
      document.removeEventListener('keydown', close)
    }
  }, [open])

  const choose = (message: InboxMessage) => {
    if (!message.read) markRead.mutate(message.id)
    setOpen(false)
    if (message.link) navigate(message.link)
  }

  const label = unread > 0 ? t('inboxUnread', { count: unread }) : t('inbox')
  return (
    <div ref={rootRef} className={cn('relative shrink-0', className)}>
      <button
        type="button"
        aria-label={label}
        title={label}
        aria-expanded={open}
        aria-controls={panelId}
        onClick={() => setOpen((value) => !value)}
        className="relative inline-flex size-[38px] items-center justify-center rounded-full border border-line bg-ground/45 text-ink backdrop-blur-[12px] transition-colors hover:bg-ground/60"
      >
        <Bell className="size-[18px]" strokeWidth={1.8} aria-hidden="true" />
        {unread > 0 ? (
          <span
            aria-hidden="true"
            className="-top-1 -right-1 absolute flex h-[18px] min-w-[18px] items-center justify-center rounded-full bg-danger px-1 font-semibold text-[10.5px] text-ground tabular-nums ring-2 ring-ground"
          >
            {unread > 9 ? '9+' : unread}
          </span>
        ) : null}
      </button>
      {open ? (
        <section
          id={panelId}
          data-theme={pageTheme}
          aria-label={t('inbox')}
          className="absolute top-[calc(100%+10px)] right-0 z-50 flex max-h-[min(560px,calc(100dvh-96px-var(--tab-bar)-var(--safe-top)))] w-[400px] flex-col max-sm:fixed max-sm:inset-x-4 max-sm:top-[calc(3.75rem+var(--safe-top))] max-sm:w-auto rounded-[14px] border border-line bg-ground-raise p-2 shadow-[0_24px_60px_color-mix(in_srgb,var(--shadow)_55%,transparent)]"
        >
          <div className="flex items-center justify-between gap-3 px-3 pt-2 pb-1.5">
            <h2 className="font-bold text-[13px] text-ink-2">{t('inbox')}</h2>
            {unread > 0 ? (
              <button
                type="button"
                onClick={() => markAllRead.mutate()}
                disabled={markAllRead.isPending}
                className="rounded-md px-1.5 py-0.5 font-medium text-[12.5px] text-ink-3 hover:bg-glass hover:text-ink"
              >
                {t('inboxMarkAllRead')}
              </button>
            ) : null}
          </div>
          <div
            className="min-h-0 flex-1 overflow-y-auto"
            onScroll={(event) => {
              const list = event.currentTarget
              if (list.scrollHeight - list.scrollTop - list.clientHeight < 80 && inbox.hasNextPage) {
                if (!inbox.isFetchingNextPage) void inbox.fetchNextPage()
              }
            }}
          >
            {messages.length === 0 ? (
              <p className="px-3 py-6 text-center text-[13px] text-ink-3">
                {inbox.isLoading ? t('inboxLoading') : t('inboxEmpty')}
              </p>
            ) : (
              <ul className="flex flex-col">
                {messages.map((message) => (
                  <li key={message.id}>
                    <InboxRow message={message} onChoose={() => choose(message)} />
                  </li>
                ))}
              </ul>
            )}
            {inbox.hasNextPage ? (
              <button
                type="button"
                onClick={() => void inbox.fetchNextPage()}
                disabled={inbox.isFetchingNextPage}
                className="mt-1 block w-full rounded-[10px] px-3 py-2 text-center font-medium text-[12.5px] text-ink-3 hover:bg-glass"
              >
                {inbox.isFetchingNextPage ? t('inboxLoading') : t('inboxOlder')}
              </button>
            ) : null}
          </div>
        </section>
      ) : null}
    </div>
  )
}

function InboxRow({ message, onChoose }: { message: InboxMessage; onChoose: () => void }) {
  const { t, i18n } = useTranslation()
  return (
    <button
      type="button"
      onClick={onChoose}
      className="grid w-full grid-cols-[10px_minmax(0,1fr)] items-start gap-2.5 rounded-[10px] px-3 py-2.5 text-left hover:bg-glass"
    >
      <span
        className={cn('mt-[7px] size-2 rounded-full', message.read ? 'bg-transparent' : 'bg-danger')}
        aria-hidden="true"
      />
      <span className="min-w-0">
        {message.read ? null : <span className="sr-only">{t('inboxUnreadMark')} </span>}
        <span className="flex items-baseline justify-between gap-3">
          <span className={cn('truncate text-[14px] text-ink', message.read ? 'font-medium' : 'font-semibold')}>
            {message.title}
          </span>
          <time dateTime={message.createdAt} className="shrink-0 text-[12px] text-ink-3 tabular-nums">
            {relativeTime(message.createdAt, i18n.language)}
          </time>
        </span>
        <span className="mt-0.5 line-clamp-2 block text-[13px] text-ink-2">{message.text}</span>
      </span>
    </button>
  )
}

const UNITS: Array<[Intl.RelativeTimeFormatUnit, number]> = [
  ['day', 86_400_000],
  ['hour', 3_600_000],
  ['minute', 60_000],
]

function relativeTime(iso: string, language: string): string {
  const elapsed = Date.parse(iso) - Date.now()
  const format = new Intl.RelativeTimeFormat(language, { numeric: 'auto' })
  for (const [unit, size] of UNITS) {
    if (Math.abs(elapsed) >= size || unit === 'minute') return format.format(Math.round(elapsed / size), unit)
  }
  return ''
}
