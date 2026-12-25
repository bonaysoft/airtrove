import { REQUEST_KINDS } from '@shared/types/common'
import type { MemberDetail, MemberDevice, MemberSummary, MemberWatching } from '@shared/types/views'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import dayjs from 'dayjs'
import { Plus } from 'lucide-react'
import { type ReactNode, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { useSearchParams } from 'react-router'
import { toast } from 'sonner'
import { deviceName } from '@/features/account/account-settings'
import { AdminBar, AdminMain } from '@/features/admin/admin-ui'
import { useProGate } from '@/features/license/pro-gate'
import {
  AddMemberDialog,
  RemoveMemberDialog,
  ResetPasswordDialog,
  WeeklyQuotaDialog,
} from '@/features/members/member-dialogs'
import { dateLocale } from '@/features/requests/request-status'
import {
  ApiError,
  cancelInvitation,
  getMember,
  inviteMember,
  listMembers,
  type MemberPatch,
  updateMember,
} from '@/shared/api'
import { useSession } from '@/shared/lib/identity'
import { queryKeys } from '@/shared/lib/query-keys'
import { cn } from '@/shared/lib/utils'
import { Skeleton } from '@/shared/ui/skeleton'

export { generateInitialPassword } from '@/features/members/member-dialogs'

type Translate = (key: string, options?: Record<string, unknown>) => string

const AVATAR_COLORS = [
  'bg-avatar-1',
  'bg-avatar-2',
  'bg-avatar-3',
  'bg-avatar-4',
  'bg-avatar-5',
  'bg-avatar-6',
  'bg-avatar-7',
  'bg-avatar-8',
]
const ROW_GRID =
  'grid grid-cols-[40px_minmax(0,1fr)_auto] gap-4 @min-[440px]:grid-cols-[40px_minmax(0,1fr)_120px_110px] @min-[600px]:grid-cols-[40px_minmax(0,1fr)_120px_150px_110px]'
const WIDE_ONLY = 'hidden @min-[600px]:block'
const MEDIUM_UP = 'hidden @min-[440px]:block'

const buttonClass =
  'inline-flex h-[34px] shrink-0 items-center gap-[7px] whitespace-nowrap rounded-[9px] px-3.5 font-semibold text-[13px] transition-colors disabled:pointer-events-none disabled:opacity-50 [&_svg]:size-3.5'
const buttonQuiet = 'bg-glass-hover text-ink hover:bg-ink/20'
const buttonLight = 'bg-brand text-brand-ink hover:brightness-105'

export function UsersPage() {
  const { t } = useTranslation()
  const [searchParams, setSearchParams] = useSearchParams()
  const members = useQuery({ queryKey: queryKeys.members.root, queryFn: listMembers })
  const [adding, setAdding] = useState(false)
  const gate = useProGate()
  const memberLimit = gate.edition?.usage.find((item) => item.limit === 'members')?.max ?? null
  const detailRef = useRef<HTMLDivElement>(null)
  const items = members.data ?? []
  const colors = useMemo(
    () => new Map(items.map((item, index) => [item.id, AVATAR_COLORS[index % AVATAR_COLORS.length] as string])),
    [items],
  )
  const selectedId = items.some((item) => item.id === searchParams.get('member'))
    ? (searchParams.get('member') as string)
    : items[0]?.id

  function select(id: string | null) {
    const params = new URLSearchParams(searchParams)
    if (id) params.set('member', id)
    else params.delete('member')
    setSearchParams(params, { replace: true, state: { keepScroll: true } })
    if (id && typeof window.matchMedia === 'function' && window.matchMedia('(max-width: 1023px)').matches) {
      requestAnimationFrame(() => detailRef.current?.scrollIntoView({ behavior: 'smooth', block: 'start' }))
    }
  }

  return (
    <>
      <AdminBar title={t('navAdminUsers')} />
      <AdminMain>
        <div className="mb-3.5 flex items-center gap-2.5">
          <h2 className="flex items-baseline gap-2.5 font-bold text-[15px] text-ink">
            {t('usersMembersHeading')}
            {members.data ? (
              <small className="font-medium text-[13px] text-ink-3 tabular-nums">
                {memberLimit === null ? items.length : `${items.length} / ${memberLimit}`}
              </small>
            ) : null}
          </h2>
          <button
            type="button"
            onClick={() => (gate.allowsMore('members') ? setAdding(true) : null)}
            className={cn(buttonClass, buttonLight, 'ml-auto')}
          >
            <Plus aria-hidden="true" />
            {t('usersAddMember')}
          </button>
        </div>
        <div className="grid grid-cols-1 items-start gap-[18px] lg:grid-cols-[minmax(0,1fr)_400px]">
          <section
            aria-label={t('navAdminUsers')}
            className="@container min-w-0 overflow-hidden rounded-2xl border border-line bg-ground-raise"
          >
            <div className={cn(ROW_GRID, 'border-line border-b px-[18px] py-2.5 font-semibold text-[12px] text-ink-3')}>
              <span />
              <span>{t('usersColumnMember')}</span>
              <span className="text-right @min-[440px]:text-left">{t('usersColumnRequests')}</span>
              <span className={WIDE_ONLY}>{t('usersColumnWatching')}</span>
              <span className={cn(MEDIUM_UP, 'text-right')}>{t('usersColumnMonth')}</span>
            </div>
            {members.isPending ? (
              <div className="flex flex-col gap-3 p-[18px]">
                <Skeleton className="h-10" />
                <Skeleton className="h-10" />
              </div>
            ) : (
              <ul>
                {items.map((member) => (
                  <MemberRow
                    key={member.id}
                    member={member}
                    color={colors.get(member.id)}
                    selected={member.id === selectedId}
                    onSelect={() => select(member.id)}
                  />
                ))}
              </ul>
            )}
          </section>
          <div
            ref={detailRef}
            className="min-w-0 scroll-mt-[calc(80px+var(--safe-top))] lg:sticky lg:top-[calc(80px+var(--safe-top))]"
          >
            {selectedId ? (
              <MemberPanel userId={selectedId} color={colors.get(selectedId)} onRemoved={() => select(null)} />
            ) : null}
          </div>
        </div>
      </AdminMain>
      <AddMemberDialog open={adding} onOpenChange={setAdding} gate={gate} />
      {gate.dialog}
    </>
  )
}

function MemberRow({
  member,
  color,
  selected,
  onSelect,
}: {
  member: MemberSummary
  color: string | undefined
  selected: boolean
  onSelect: () => void
}) {
  const { t, i18n } = useTranslation()
  return (
    <li className="border-line border-t first:border-t-0">
      <button
        type="button"
        aria-current={selected ? 'true' : undefined}
        onClick={onSelect}
        className={cn(
          ROW_GRID,
          'group w-full items-center px-[18px] py-3.5 text-left transition-colors hover:bg-glass',
          selected && 'bg-glass-hover hover:bg-glass-hover',
        )}
      >
        <MemberAvatar member={member} color={color} />
        <span className="min-w-0">
          <b className="flex items-center font-semibold text-[15px]">
            <span className="truncate">{member.name}</span>
            {member.role === 'admin' ? <RoleChip>{t('administrator')}</RoleChip> : null}
            {member.invitation ? <RoleChip>{t('usersInvitePending')}</RoleChip> : null}
          </b>
          <small
            className={cn(
              'mt-[3px] block truncate text-[12px] text-ink-3 group-hover:text-ink-2',
              selected && 'text-ink-2',
            )}
          >
            {member.invitation
              ? t('usersInviteWaiting')
              : member.mustChangePassword
                ? t('usersWaitingFirstSignIn')
                : lastActive(member, t, i18n.language)}
          </small>
        </span>
        <span className="text-right @min-[440px]:text-left">
          <ApprovalDot autoApprove={member.autoApprove} />
        </span>
        <span className={cn(WIDE_ONLY, 'min-w-0')}>
          <WatchingLine watching={member.watching} />
        </span>
        <span className={cn(MEDIUM_UP, 'text-right text-[13px] text-ink-2 tabular-nums')}>
          {t('usersMonthRequests', { count: member.monthRequests })}
        </span>
      </button>
    </li>
  )
}

function MemberPanel({
  userId,
  color,
  onRemoved,
}: {
  userId: string
  color: string | undefined
  onRemoved: () => void
}) {
  const { t, i18n } = useTranslation()
  const queryClient = useQueryClient()
  const session = useSession()
  const detail = useQuery({ queryKey: queryKeys.members.detail(userId), queryFn: () => getMember(userId) })
  const [quota, setQuota] = useState<MemberDetail | null>(null)
  const [removing, setRemoving] = useState<MemberDetail | null>(null)
  const [resetting, setResetting] = useState<MemberDetail | null>(null)
  const [changeFailed, setChangeFailed] = useState<'autoApprove' | 'role' | null>(null)
  const gate = useProGate()

  const change = useMutation({
    mutationFn: (patch: MemberPatch) => updateMember(userId, patch),
    onMutate: () => setChangeFailed(null),
    onSuccess: (updated) => queryClient.setQueryData(queryKeys.members.detail(userId), updated),
    onError: (_, patch) => setChangeFailed(patch.role ? 'role' : 'autoApprove'),
    onSettled: () => queryClient.invalidateQueries({ queryKey: queryKeys.members.root }),
  })

  const resendInvitation = useMutation({
    mutationFn: () => {
      const current = detail.data as MemberDetail
      return inviteMember({ name: current.name, email: current.email })
    },
    onSuccess: async () => {
      toast.success(t('usersInviteResent'))
      await queryClient.invalidateQueries({ queryKey: queryKeys.members.root })
    },
    onError: (error: Error) => {
      if (!(error instanceof ApiError && gate.explains(error))) toast.error(t('usersChangeFailed'))
    },
  })

  const cancelInvite = useMutation({
    mutationFn: (invitationId: string) => cancelInvitation(invitationId),
    onSuccess: async () => {
      toast.success(t('usersInviteCancelled'))
      onRemoved()
      await queryClient.invalidateQueries({ queryKey: queryKeys.members.root })
    },
    onError: () => toast.error(t('usersChangeFailed')),
  })

  const member = detail.data
  if (!member) {
    return (
      <aside className="rounded-2xl border border-line bg-ground-raise p-5">
        <Skeleton className="h-14" />
      </aside>
    )
  }
  const admin = member.role === 'admin'
  const self = session.data?.user?.id === member.id
  const role = admin ? t('administrator') : t('usersRoleMember')
  const invitation = member.invitation
  const devices = deviceLabels(member.devices, t('usersUnknownBrowser'))

  return (
    <aside
      aria-label={member.name}
      className="overflow-hidden rounded-2xl border border-line bg-ground-raise lg:max-h-[calc(100dvh-96px-var(--safe-top))] lg:overflow-y-auto"
    >
      <div className="flex items-center gap-3.5 p-5">
        <MemberAvatar member={member} color={color} large />
        <div className="min-w-0">
          <b className="block truncate font-semibold text-[19px]">{member.name}</b>
          <small className="mt-1 block truncate text-[13px] text-ink-3">
            {role} · {self ? member.email : lastActive(member, t, i18n.language)}
          </small>
        </div>
      </div>
      <dl className="grid grid-cols-3 border-line border-t">
        <Stat value={member.monthRequests} label={t('usersStatRequests')} />
        <Stat value={member.monthWatched} label={t('usersStatWatched')} />
        <Stat value={devices.length} label={t('usersStatDevices')} />
      </dl>

      <h3 className="border-line border-t px-5 pt-4 pb-2.5 font-semibold text-[12px] text-ink-3">
        {t('usersRecentRequests')}
      </h3>
      {member.recentRequests.length ? (
        <ul className="flex gap-2 overflow-hidden px-5 pb-[18px]">
          {member.recentRequests.map((request) => (
            <li key={request.id} className="w-[52px] flex-none" title={request.title}>
              {request.imageUrl ? (
                <img
                  src={request.imageUrl}
                  alt={request.title}
                  className="aspect-[2/3] w-full rounded-[5px] object-cover"
                />
              ) : (
                <span className="grid aspect-[2/3] w-full place-items-center rounded-[5px] bg-glass p-1 text-center text-[10px] text-ink-2 leading-tight">
                  {request.title}
                </span>
              )}
            </li>
          ))}
        </ul>
      ) : (
        <p className="px-5 pb-[18px] text-[13px] text-ink-3">{t('usersNoRequests')}</p>
      )}

      {invitation ? (
        <PanelRow
          label={t('usersInvitePending')}
          hint={
            dayjs(invitation.expiresAt).isBefore(dayjs())
              ? t('usersInviteExpired')
              : t('usersInviteExpires', {
                  date: dayjs(invitation.expiresAt)
                    .locale(dateLocale(i18n.language))
                    .format(
                      t(dayjs(invitation.expiresAt).isSame(dayjs(), 'year') ? 'usersDayFormat' : 'usersYearDayFormat'),
                    ),
                })
          }
        >
          <div className="flex gap-2">
            <button
              type="button"
              className={cn(buttonClass, buttonQuiet)}
              disabled={resendInvitation.isPending}
              onClick={() => resendInvitation.mutate()}
            >
              {t('usersInviteResend')}
            </button>
            <button
              type="button"
              className={cn(buttonClass, buttonQuiet, 'text-danger')}
              disabled={cancelInvite.isPending}
              onClick={() => cancelInvite.mutate(invitation.id)}
            >
              {t('usersInviteCancel')}
            </button>
          </div>
        </PanelRow>
      ) : null}

      <PanelRow
        label={t('usersAutoApprove')}
        hint={admin ? t('usersAdminAlwaysApproved') : t('usersAutoApproveHint')}
        error={changeFailed === 'autoApprove' ? t('usersChangeFailed') : undefined}
        labelId="member-auto-approve"
      >
        <PolicySwitch
          labelledBy="member-auto-approve"
          checked={member.autoApprove}
          disabled={admin || change.isPending}
          onChange={(checked) => change.mutate({ autoApprove: checked })}
        />
      </PanelRow>
      <PanelRow label={t('usersWeeklyQuota')} hint={admin ? t('usersQuotaAdmin') : quotaSummary(member, t)}>
        {admin ? null : (
          <button
            type="button"
            className={cn(buttonClass, buttonQuiet)}
            onClick={() => (gate.allowsFeature('weeklyQuotas') ? setQuota(member) : null)}
          >
            {t('usersQuotaSet')}
          </button>
        )}
      </PanelRow>
      <PanelRow label={t('usersDevices')} hint={devices.length ? devices.join(' · ') : t('usersNoDevices')} />
      <PanelRow
        label={t('usersRole')}
        hint={self ? t('usersRoleSelfHint') : undefined}
        error={changeFailed === 'role' ? t('usersChangeFailed') : undefined}
      >
        {self ? null : (
          <RoleSegment
            value={member.role}
            disabled={change.isPending}
            onChange={(next) => change.mutate({ role: next })}
          />
        )}
      </PanelRow>
      {admin ? null : (
        <PanelRow label={t('usersResetPassword')} hint={t('usersResetPasswordHint')}>
          <button type="button" className={cn(buttonClass, buttonQuiet)} onClick={() => setResetting(member)}>
            {t('usersResetPassword')}
          </button>
        </PanelRow>
      )}
      {self ? null : (
        <PanelRow
          label={<span className="text-danger">{t('usersRemoveTitle')}</span>}
          hint={admin ? t('usersRemoveAdminHint') : t('usersRemoveHint')}
        >
          <button
            type="button"
            className={cn(buttonClass, buttonQuiet, 'text-danger')}
            disabled={admin}
            onClick={() => setRemoving(member)}
          >
            {t('usersRemove')}
          </button>
        </PanelRow>
      )}

      <WeeklyQuotaDialog member={quota} onClose={() => setQuota(null)} />
      {gate.dialog}
      <ResetPasswordDialog member={resetting} onClose={() => setResetting(null)} />
      <RemoveMemberDialog
        member={removing}
        onClose={() => setRemoving(null)}
        onRemoved={() => {
          setRemoving(null)
          onRemoved()
        }}
      />
    </aside>
  )
}

function PanelRow({
  label,
  hint,
  error,
  labelId,
  children,
}: {
  label: ReactNode
  hint?: string
  error?: string
  labelId?: string
  children?: ReactNode
}) {
  return (
    <div className="flex items-center gap-3 border-line border-t px-5 py-3.5 text-[14px]">
      <div className="min-w-0 flex-1">
        <span id={labelId}>{label}</span>
        {hint ? <small className="mt-[3px] block text-[12px] text-ink-3">{hint}</small> : null}
        {error ? (
          <small role="alert" className="mt-[3px] block text-[12px] text-danger">
            {error}
          </small>
        ) : null}
      </div>
      {children}
    </div>
  )
}

function PolicySwitch({
  labelledBy,
  checked,
  disabled,
  onChange,
}: {
  labelledBy: string
  checked: boolean
  disabled?: boolean
  onChange: (checked: boolean) => void
}) {
  return (
    <button
      type="button"
      role="switch"
      aria-labelledby={labelledBy}
      aria-checked={checked}
      aria-disabled={disabled ? true : undefined}
      onClick={() => (disabled ? undefined : onChange(!checked))}
      className={cn(
        'relative h-6 w-10 flex-none rounded-full transition-colors focus-visible:outline-2 focus-visible:outline-brand focus-visible:outline-offset-2',
        checked ? 'bg-brand' : 'bg-ink/20',
        disabled && 'cursor-not-allowed opacity-60',
      )}
    >
      <i
        aria-hidden="true"
        className={cn(
          'absolute top-[3px] size-[18px] rounded-full transition-all',
          checked ? 'left-[19px] bg-brand-ink' : 'left-[3px] bg-ink-2',
        )}
      />
    </button>
  )
}

function RoleSegment({
  value,
  disabled,
  onChange,
}: {
  value: MemberSummary['role']
  disabled?: boolean
  onChange: (role: MemberSummary['role']) => void
}) {
  const { t } = useTranslation()
  const options: Array<[MemberSummary['role'], string]> = [
    ['user', t('usersRoleMember')],
    ['admin', t('administrator')],
  ]
  return (
    <fieldset aria-label={t('usersRole')} className="inline-flex flex-none rounded-[10px] bg-glass p-[3px]">
      {options.map(([option, label]) => (
        <button
          key={option}
          type="button"
          aria-pressed={value === option}
          disabled={disabled}
          onClick={() => (value === option ? undefined : onChange(option))}
          className={cn(
            'h-8 rounded-lg px-3.5 font-semibold text-[14px] text-ink-2 transition-colors',
            value === option && 'bg-glass-hover text-ink',
          )}
        >
          {label}
        </button>
      ))}
    </fieldset>
  )
}

function Stat({ value, label }: { value: number; label: string }) {
  return (
    <div className="flex flex-col-reverse px-5 py-3.5 [&+&]:border-line [&+&]:border-l">
      <dt className="text-[12px] text-ink-3">{label}</dt>
      <dd className="font-semibold text-[20px] tabular-nums">{value}</dd>
    </div>
  )
}

function RoleChip({ children }: { children: ReactNode }) {
  return (
    <span className="ml-1.5 inline-flex h-[22px] flex-none items-center rounded-[5px] bg-glass-hover px-[7px] font-semibold text-[12px] text-ink-2">
      {children}
    </span>
  )
}

function ApprovalDot({ autoApprove }: { autoApprove: boolean }) {
  const { t } = useTranslation()
  return (
    <span className="inline-flex items-center gap-[7px] whitespace-nowrap text-[13px] text-ink-2">
      <i className={cn('size-2 rounded-full', autoApprove ? 'bg-ready' : 'bg-in-flight')} />
      {autoApprove ? t('usersAutoApprove') : t('usersNeedsApproval')}
    </span>
  )
}

function WatchingLine({ watching }: { watching: MemberWatching | null }) {
  const { t } = useTranslation()
  if (!watching) return <span className="text-[12px] text-ink-3 group-hover:text-ink-2">—</span>
  return (
    <span className="flex min-w-0 items-center gap-2 text-[12px] text-ink-2">
      {watching.imageUrl ? (
        <img src={watching.imageUrl} alt="" className="h-[39px] w-[26px] flex-none rounded-[4px] object-cover" />
      ) : (
        <span className="h-[39px] w-[26px] flex-none rounded-[4px] bg-glass" />
      )}
      <span className="truncate">{t('usersWatchingNow', { title: watchingTitle(watching) })}</span>
    </span>
  )
}

function MemberAvatar({
  member,
  color,
  large,
}: {
  member: Pick<MemberSummary, 'name'>
  color: string | undefined
  large?: boolean
}) {
  return (
    <span
      aria-hidden="true"
      className={cn(
        'grid flex-none place-items-center rounded-full font-bold text-avatar-ink',
        color ?? AVATAR_COLORS[0],
        large ? 'size-14 text-[20px]' : 'size-10 text-[15px]',
      )}
    >
      {member.name.slice(0, 1).toUpperCase()}
    </span>
  )
}

function watchingTitle(watching: MemberWatching): string {
  if (watching.kind === 'movie' || watching.seasonNumber === null || watching.episodeNumber === null) {
    return watching.title
  }
  return `${watching.title} S${watching.seasonNumber}E${watching.episodeNumber}`
}

function lastActive(member: Pick<MemberSummary, 'lastActiveAt'>, t: Translate, language: string): string {
  if (!member.lastActiveAt) return t('usersNeverActive')
  return t('usersLastActive', { when: relativeDay(member.lastActiveAt, Date.now(), t, language) })
}

export function relativeDay(at: string, now: number, t: Translate, language: string): string {
  const then = dayjs(at)
  const current = dayjs(now)
  const minutes = current.diff(then, 'minute')
  if (minutes < 1) return t('usersJustNow')
  if (minutes < 60) return t('usersMinutesAgo', { count: minutes })
  if (then.isSame(current, 'day')) return t('usersHoursAgo', { count: current.diff(then, 'hour') })
  if (then.isSame(current.subtract(1, 'day'), 'day')) return t('usersYesterday')
  const format = then.isSame(current, 'year') ? 'usersDayFormat' : 'usersYearDayFormat'
  return then.locale(dateLocale(language)).format(t(format))
}

function quotaSummary(member: Pick<MemberSummary, 'weeklyQuotas'>, t: Translate): string {
  const parts = REQUEST_KINDS.flatMap((kind) => {
    const limit = member.weeklyQuotas[kind]
    if (limit === null) return []
    return [limit === 0 ? t(`usersQuotaZero_${kind}`) : t(`usersQuotaLimit_${kind}`, { count: limit })]
  })
  return parts.length ? parts.join(t('usersQuotaSeparator')) : t('usersQuotaNone')
}

function deviceLabels(devices: MemberDevice[], unknownBrowser: string): string[] {
  const labels = devices.map((device) =>
    device.kind === 'browser'
      ? device.userAgent
        ? deviceName(device.userAgent)
        : unknownBrowser
      : [device.device, device.client].filter(Boolean).join(' · '),
  )
  return [...new Set(labels)]
}
