import type {
  Subscription,
  SubscriptionInput,
  SubscriptionMode,
  SubscriptionScope,
  SubscriptionSubject,
} from '@shared/types/subscriptions'
import type { TFunction } from 'i18next'
import { Bell, BellRing, Check, ChevronDown, UserPlus } from 'lucide-react'
import { type ComponentProps, type ReactElement, useId, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { toast } from 'sonner'
import { isMetadataUnavailableError } from '@/features/requests/request-status'
import { ActionSibling, primaryClassName, quietClassName } from '@/routes/title-page'
import { useChangeFollow, useFollow, useUnfollow } from '@/shared/lib/hooks/use-subscription-queries'
import { cn } from '@/shared/lib/utils'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/shared/ui/dropdown-menu'

export type FollowControlLook = 'pill' | 'icon' | 'chip'

interface FollowChoice {
  mode: SubscriptionMode
  scope: SubscriptionScope
}

export function FollowControl({
  subject,
  subjectKey,
  name,
  follow,
  look,
}: {
  subject: SubscriptionSubject
  subjectKey: string
  name: string
  follow: Subscription | null | undefined
  look: FollowControlLook
}) {
  const { t } = useTranslation()
  const stopId = useId()
  const create = useFollow()
  const change = useChangeFollow()
  const unfollow = useUnfollow()
  const busy = follow === undefined || create.isPending || change.isPending || unfollow.isPending
  const failed = (error: unknown) =>
    toast.error(
      isMetadataUnavailableError(error)
        ? t('requestMetadataUnavailable')
        : error instanceof Error
          ? error.message
          : t('followFailed'),
    )

  const start = (input: SubscriptionInput) =>
    create.mutate(
      { subjectKey, ...input },
      { onSuccess: () => toast.success(t(`followDone_${subject}`, { name })), onError: failed },
    )
  const stop = () =>
    unfollow.mutate(subjectKey, {
      onSuccess: () => toast.success(t(`followStopped_${subject}`, { name })),
      onError: failed,
    })

  return (
    <DropdownMenu>
      <DropdownMenuTrigger
        disabled={busy}
        render={<FollowTrigger look={look} subject={subject} follow={follow ?? null} disabled={busy} />}
      />
      <DropdownMenuContent align="start" sideOffset={8} className="w-72 rounded-xl p-1.5">
        {follow ? (
          <FollowChoices
            subject={subject}
            choice={choiceOf(follow)}
            onChange={(input) =>
              change.mutate(
                { subjectKey, ...input },
                { onSuccess: () => toast.success(t('followChanged')), onError: failed },
              )
            }
          />
        ) : (
          <NewFollowChoices subject={subject} onFollow={start} />
        )}
        {follow ? (
          <>
            <DropdownMenuSeparator />
            <DropdownMenuItem
              className="rounded-lg px-2.5 py-2 text-[14px]"
              aria-labelledby={`${stopId}-label`}
              aria-describedby={`${stopId}-note`}
              onClick={stop}
            >
              <span className="flex flex-col items-start gap-0.5">
                <span id={`${stopId}-label`}>{t(`followStop_${subject}`)}</span>
                <span id={`${stopId}-note`} className="text-[12px] text-ink-2 leading-snug">
                  {t('followStopNote')}
                </span>
              </span>
            </DropdownMenuItem>
          </>
        ) : null}
      </DropdownMenuContent>
    </DropdownMenu>
  )
}

function NewFollowChoices({
  subject,
  onFollow,
}: {
  subject: SubscriptionSubject
  onFollow: (input: SubscriptionInput) => void
}) {
  const { t } = useTranslation()
  const [choice, setChoice] = useState<FollowChoice>({ mode: 'notify', scope: 'new' })
  return (
    <>
      <FollowChoices
        subject={subject}
        choice={choice}
        onChange={(input) => setChoice((current) => ({ ...current, ...input }))}
      />
      <DropdownMenuSeparator />
      <DropdownMenuItem
        className="justify-center rounded-lg bg-brand px-2.5 py-2 font-semibold text-[14px] text-brand-ink focus:bg-brand focus:text-brand-ink"
        onClick={() => onFollow(inputOf(subject, choice))}
      >
        {t(`followAction_${subject}`)}
      </DropdownMenuItem>
    </>
  )
}

function FollowChoices({
  subject,
  choice,
  onChange,
}: {
  subject: SubscriptionSubject
  choice: FollowChoice
  onChange: (input: Partial<FollowChoice>) => void
}) {
  const { t } = useTranslation()
  const item = 'rounded-lg px-2.5 py-2 text-[14px]'
  return (
    <DropdownMenuGroup>
      <DropdownMenuLabel>{t('followHow')}</DropdownMenuLabel>
      <DropdownMenuRadioGroup
        value={choice.mode}
        onValueChange={(mode) => onChange({ mode: mode as SubscriptionMode })}
      >
        <DropdownMenuRadioItem value="notify" className={item}>
          {t(`followModeNotify_${subject}`)}
        </DropdownMenuRadioItem>
        <DropdownMenuRadioItem value="auto" className={item}>
          {t(`followModeAuto_${subject}`)}
        </DropdownMenuRadioItem>
      </DropdownMenuRadioGroup>
    </DropdownMenuGroup>
  )
}

function FollowTrigger({
  look,
  subject,
  follow,
  ...props
}: {
  look: FollowControlLook
  subject: SubscriptionSubject
  follow: Subscription | null
} & Omit<ComponentProps<'button'>, 'children'>): ReactElement {
  const { t } = useTranslation()
  const label = follow ? t(`followingState_${subject}`) : t(`followAction_${subject}`)
  const hint = follow ? followLine(follow, t) : undefined
  if (look === 'icon') {
    return (
      <ActionSibling
        label={label}
        title={hint ?? label}
        pressed={Boolean(follow)}
        aria-pressed={Boolean(follow)}
        {...props}
      >
        {follow ? (
          <BellRing className="size-[22px]" strokeWidth={1.8} aria-hidden="true" />
        ) : (
          <Bell className="size-[22px]" strokeWidth={1.8} aria-hidden="true" />
        )}
      </ActionSibling>
    )
  }
  if (look === 'chip') {
    return (
      <button
        type="button"
        title={hint}
        {...props}
        className="mt-2 inline-flex h-8 items-center gap-1 rounded-full bg-glass px-3.5 font-semibold text-[13px] text-ink transition-colors hover:bg-glass-hover disabled:opacity-60"
      >
        {label}
        <ChevronDown className="size-3.5" strokeWidth={2} aria-hidden="true" />
      </button>
    )
  }
  return (
    <button
      type="button"
      title={hint}
      aria-pressed={Boolean(follow)}
      {...props}
      className={cn(primaryClassName, quietClassName, 'disabled:opacity-70')}
    >
      {follow ? (
        <Check className="size-5 shrink-0" strokeWidth={2} aria-hidden="true" />
      ) : (
        <UserPlus className="size-5 shrink-0" strokeWidth={1.8} aria-hidden="true" />
      )}
      {label}
    </button>
  )
}

export function followLine(follow: Subscription, t: TFunction): string {
  if (follow.mode === 'notify') {
    return follow.newCount > 0 ? t('followNewWorks', { count: follow.newCount }) : t('followNoNewWorks')
  }
  if (follow.subject === 'series') return t('followLineAuto_series')
  return t(follow.scope === 'all' ? 'followLineAuto_all' : 'followLineAuto_new')
}

function choiceOf(follow: Subscription): FollowChoice {
  return { mode: follow.mode, scope: follow.scope ?? 'new' }
}

function inputOf(subject: SubscriptionSubject, choice: FollowChoice): SubscriptionInput {
  if (choice.mode === 'notify') return { mode: 'notify' }
  if (subject === 'series') return { mode: 'auto' }
  if (subject === 'artist') return { mode: 'auto' }
  return { mode: 'auto', bookFormats: 'both' }
}
