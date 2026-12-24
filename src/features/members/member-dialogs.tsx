import type { RequestKind } from '@shared/types/common'
import type { MemberInvitation } from '@shared/types/identity'
import type { WeeklyQuotas } from '@shared/types/requests'
import { MAX_WEEKLY_QUOTA, type MemberSummary } from '@shared/types/views'
import { useMutation, useQueryClient } from '@tanstack/react-query'
import { Copy, RefreshCw } from 'lucide-react'
import { type FormEvent, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { toast } from 'sonner'
import type { ProGate } from '@/features/license/pro-gate'
import { ApiError, inviteMember, removeMember, updateMember } from '@/shared/api'
import { authClient } from '@/shared/lib/auth-client'
import { queryKeys } from '@/shared/lib/query-keys'
import { cn } from '@/shared/lib/utils'
import { Button } from '@/shared/ui/button'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/shared/ui/dialog'
import { Field, FieldDescription, FieldError, FieldLabel } from '@/shared/ui/field'
import { Input } from '@/shared/ui/input'

const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/

export function generateInitialPassword(): string {
  const letters = 'abcdefghijkmnpqrstuvwxyz'
  const bytes = crypto.getRandomValues(new Uint8Array(16))
  const chars = [...bytes].map((byte) => letters[byte % letters.length])
  return [0, 4, 8, 12].map((start) => chars.slice(start, start + 4).join('')).join('-')
}

function InitialPasswordField({
  value,
  onChange,
  error,
}: {
  value: string
  onChange: (value: string) => void
  error?: string
}) {
  const { t } = useTranslation()
  return (
    <Field data-invalid={error ? true : undefined}>
      <FieldLabel htmlFor="initial-password">{t('usersInitialPassword')}</FieldLabel>
      <div className="flex gap-2">
        <Input
          id="initial-password"
          value={value}
          onChange={(event) => onChange(event.target.value)}
          aria-invalid={error ? true : undefined}
          className="font-mono"
          autoComplete="off"
        />
        <Button type="button" variant="secondary" onClick={() => onChange(generateInitialPassword())}>
          <RefreshCw data-icon="inline-start" />
          {t('usersAnotherPassword')}
        </Button>
      </div>
      {error ? <FieldError>{error}</FieldError> : <FieldDescription>{t('usersInitialPasswordHint')}</FieldDescription>}
    </Field>
  )
}

export function signInAddress(): string {
  return `${window.location.origin}/login`
}

function CredentialsSummary({ email, password }: { email: string; password: string }) {
  const { t } = useTranslation()
  const address = signInAddress()
  async function copy() {
    await navigator.clipboard.writeText(t('usersCredentialsCopy', { address, email, password }))
    toast.success(t('copied'))
  }
  return (
    <div className="flex items-center gap-3 rounded-[10px] bg-glass px-4 py-3">
      <dl className="min-w-0 flex-1 text-[14px]">
        <dt className="sr-only">{t('usersSignInAddress')}</dt>
        <dd className="truncate text-ink-2">{address}</dd>
        <dt className="sr-only">{t('authEmail')}</dt>
        <dd className="truncate">{email}</dd>
        <dt className="sr-only">{t('usersInitialPassword')}</dt>
        <dd className="font-mono text-ink-2">{password}</dd>
      </dl>
      <Button type="button" variant="secondary" size="sm" onClick={() => void copy()}>
        <Copy data-icon="inline-start" />
        {t('copy')}
      </Button>
    </div>
  )
}

type AddMethod = 'direct' | 'invite'

function InviteLinkSummary({ link }: { link: string }) {
  const { t } = useTranslation()
  async function copy() {
    await navigator.clipboard.writeText(link)
    toast.success(t('copied'))
  }
  return (
    <div className="flex items-center gap-3 rounded-[10px] bg-glass px-4 py-3">
      <dl className="min-w-0 flex-1 text-[14px]">
        <dt className="sr-only">{t('usersInviteLink')}</dt>
        <dd className="break-all font-mono text-[12px] text-ink-2">{link}</dd>
      </dl>
      <Button type="button" variant="secondary" size="sm" onClick={() => void copy()}>
        <Copy data-icon="inline-start" />
        {t('copy')}
      </Button>
    </div>
  )
}

export function AddMemberDialog({
  open,
  onOpenChange,
  gate,
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
  gate: ProGate
}) {
  const { t } = useTranslation()
  const queryClient = useQueryClient()
  const [method, setMethod] = useState<AddMethod>('direct')
  const [form, setForm] = useState(() => ({ name: '', email: '', password: generateInitialPassword() }))
  const [errors, setErrors] = useState<Partial<Record<'name' | 'email' | 'password' | 'form', string>>>({})
  const [added, setAdded] = useState<{ name: string; email: string; password: string } | null>(null)
  const [invited, setInvited] = useState<{ name: string; invitation: MemberInvitation } | null>(null)

  const create = useMutation({
    mutationFn: async (account: typeof form) => {
      const { error } = await authClient.admin.createUser({
        name: account.name.trim(),
        email: account.email.trim().toLowerCase(),
        password: account.password,
        role: 'user',
      })
      if (error) {
        throw Object.assign(new Error(error.message ?? 'Failed to add the member.'), {
          code: error.code,
          status: error.status,
        })
      }
    },
    onSuccess: async (_, account) => {
      setAdded({ name: account.name.trim(), email: account.email.trim().toLowerCase(), password: account.password })
      await queryClient.invalidateQueries({ queryKey: queryKeys.members.root })
    },
    onError: (error: Error & { code?: string; status?: number }) => {
      if (error.status === 403) {
        close(false)
        gate.explain({ kind: 'limit', limit: 'members', edition: '', max: null })
      } else if (error.code === 'USER_ALREADY_EXISTS_USE_ANOTHER_EMAIL') setErrors({ email: t('usersEmailTaken') })
      else setErrors({ form: t('authSomethingWrong') })
    },
  })

  const invite = useMutation({
    mutationFn: (account: typeof form) =>
      inviteMember({ name: account.name.trim(), email: account.email.trim().toLowerCase() }),
    onSuccess: async (invitation, account) => {
      setInvited({ name: account.name.trim(), invitation })
      await queryClient.invalidateQueries({ queryKey: queryKeys.members.root })
    },
    onError: (error: Error) => {
      if (error instanceof ApiError && gate.explains(error)) close(false)
      else if (error instanceof ApiError && error.status === 409) setErrors({ email: t('usersMemberExists') })
      else setErrors({ form: t('authSomethingWrong') })
    },
  })

  function close(next: boolean) {
    onOpenChange(next)
    if (!next) {
      setForm({ name: '', email: '', password: generateInitialPassword() })
      setErrors({})
      setAdded(null)
      setInvited(null)
      setMethod('direct')
    }
  }

  function submit(event: FormEvent) {
    event.preventDefault()
    const found = {
      ...(form.name.trim() ? {} : { name: t('authNameRequired') }),
      ...(EMAIL_PATTERN.test(form.email.trim()) ? {} : { email: t('authEmailInvalid') }),
      ...(method === 'direct' && form.password.length < 8 ? { password: t('authPasswordTooShort') } : {}),
    }
    setErrors(found)
    if (Object.keys(found).length) return
    if (method === 'direct') create.mutate(form)
    else invite.mutate(form)
  }

  return (
    <Dialog open={open} onOpenChange={close}>
      <DialogContent className="sm:max-w-md">
        {invited ? (
          <>
            <DialogHeader>
              <DialogTitle>{t('usersInviteSentTitle', { name: invited.name })}</DialogTitle>
              <DialogDescription>
                {invited.invitation.mailed
                  ? t('usersInviteSentLead', { email: invited.invitation.email })
                  : t('usersInviteNoMail', { email: invited.invitation.email })}
              </DialogDescription>
            </DialogHeader>
            <InviteLinkSummary link={invited.invitation.link} />
            <DialogFooter>
              <Button type="button" onClick={() => close(false)}>
                {t('done')}
              </Button>
            </DialogFooter>
          </>
        ) : added ? (
          <>
            <DialogHeader>
              <DialogTitle>{t('usersAddedTitle', { name: added.name })}</DialogTitle>
              <DialogDescription>{t('usersAddedLead')}</DialogDescription>
            </DialogHeader>
            <CredentialsSummary email={added.email} password={added.password} />
            <DialogFooter>
              <Button type="button" onClick={() => close(false)}>
                {t('done')}
              </Button>
            </DialogFooter>
          </>
        ) : (
          <form noValidate onSubmit={submit} className="flex flex-col gap-4">
            <DialogHeader>
              <DialogTitle>{t('usersAddMember')}</DialogTitle>
              <DialogDescription>
                {method === 'direct' ? t('usersAddMemberLead') : t('usersInviteLead')}
              </DialogDescription>
            </DialogHeader>
            <Field data-invalid={errors.name ? true : undefined}>
              <FieldLabel htmlFor="member-name">{t('authName')}</FieldLabel>
              <Input
                id="member-name"
                value={form.name}
                onChange={(event) => setForm({ ...form, name: event.target.value })}
                aria-invalid={errors.name ? true : undefined}
                autoComplete="off"
              />
              {errors.name ? <FieldError>{errors.name}</FieldError> : null}
            </Field>
            <Field data-invalid={errors.email ? true : undefined}>
              <FieldLabel htmlFor="member-email">{t('authEmail')}</FieldLabel>
              <Input
                id="member-email"
                type="email"
                value={form.email}
                onChange={(event) => setForm({ ...form, email: event.target.value })}
                aria-invalid={errors.email ? true : undefined}
                autoComplete="off"
              />
              {errors.email ? <FieldError>{errors.email}</FieldError> : null}
            </Field>
            <fieldset className="flex flex-col gap-2">
              <legend className="mb-2 font-medium text-sm">{t('usersAddMethod')}</legend>
              <div className="grid grid-cols-2 gap-2">
                {(['direct', 'invite'] as const).map((value) => (
                  <button
                    key={value}
                    type="button"
                    aria-pressed={method === value}
                    onClick={() => {
                      if (value === 'invite' && !gate.allowsFeature('emailInvites')) return
                      setMethod(value)
                    }}
                    className={cn(
                      'rounded-[10px] border px-3 py-2.5 text-left text-[13px] transition-colors',
                      method === value ? 'border-ink bg-glass-hover text-ink' : 'border-line text-ink-2 hover:text-ink',
                    )}
                  >
                    <b className="block font-semibold">{t(`usersAddMethod_${value}`)}</b>
                    <span className="mt-0.5 block text-[12px] text-ink-3">{t(`usersAddMethod_${value}Hint`)}</span>
                  </button>
                ))}
              </div>
            </fieldset>
            {method === 'direct' ? (
              <InitialPasswordField
                value={form.password}
                onChange={(password) => setForm({ ...form, password })}
                error={errors.password}
              />
            ) : null}
            {errors.form ? (
              <p role="alert" className="text-danger text-sm">
                {errors.form}
              </p>
            ) : null}
            <DialogFooter>
              <Button type="button" variant="secondary" onClick={() => close(false)}>
                {t('cancel')}
              </Button>
              <Button type="submit" disabled={create.isPending || invite.isPending}>
                {method === 'direct' ? t('usersCreateAccount') : t('usersSendInvite')}
              </Button>
            </DialogFooter>
          </form>
        )}
      </DialogContent>
    </Dialog>
  )
}

export function ResetPasswordDialog({
  member,
  onClose,
}: {
  member: Pick<MemberSummary, 'id' | 'name' | 'email'> | null
  onClose: () => void
}) {
  const { t } = useTranslation()
  const queryClient = useQueryClient()
  const [password, setPassword] = useState(generateInitialPassword)
  const [error, setError] = useState<string | undefined>()
  const [done, setDone] = useState(false)

  const reset = useMutation({
    mutationFn: async () => {
      const { error: failure } = await authClient.admin.setUserPassword({
        userId: (member as MemberSummary).id,
        newPassword: password,
      })
      if (failure) throw new Error(failure.message ?? 'Failed to reset the password.')
    },
    onSuccess: async () => {
      setDone(true)
      await queryClient.invalidateQueries({ queryKey: queryKeys.members.root })
    },
    onError: () => setError(t('authSomethingWrong')),
  })

  function close() {
    onClose()
    setPassword(generateInitialPassword())
    setError(undefined)
    setDone(false)
  }

  return (
    <Dialog open={member !== null} onOpenChange={(open) => (open ? undefined : close())}>
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>{t('usersResetPasswordTitle', { name: member?.name ?? '' })}</DialogTitle>
          <DialogDescription>{done ? t('usersAddedLead') : t('usersResetPasswordLead')}</DialogDescription>
        </DialogHeader>
        {done && member ? (
          <>
            <CredentialsSummary email={member.email} password={password} />
            <DialogFooter>
              <Button type="button" onClick={close}>
                {t('done')}
              </Button>
            </DialogFooter>
          </>
        ) : (
          <form
            noValidate
            className="flex flex-col gap-4"
            onSubmit={(event) => {
              event.preventDefault()
              if (password.length < 8) return setError(t('authPasswordTooShort'))
              reset.mutate()
            }}
          >
            <InitialPasswordField value={password} onChange={setPassword} error={error} />
            <DialogFooter>
              <Button type="button" variant="secondary" onClick={close}>
                {t('cancel')}
              </Button>
              <Button type="submit" disabled={reset.isPending}>
                {t('usersResetPassword')}
              </Button>
            </DialogFooter>
          </form>
        )}
      </DialogContent>
    </Dialog>
  )
}

const QUOTA_KINDS = ['movie', 'tv', 'music', 'book'] as const

export function WeeklyQuotaDialog({
  member,
  onClose,
}: {
  member: Pick<MemberSummary, 'id' | 'name' | 'weeklyQuotas'> | null
  onClose: () => void
}) {
  const { t } = useTranslation()
  const queryClient = useQueryClient()
  const [values, setValues] = useState<Record<RequestKind, string>>(() => quotaFields(member?.weeklyQuotas))
  const [invalid, setInvalid] = useState<RequestKind[]>([])
  const [shown, setShown] = useState(member?.id)
  if (member?.id !== shown) {
    setShown(member?.id)
    setValues(quotaFields(member?.weeklyQuotas))
    setInvalid([])
  }

  const save = useMutation({
    mutationFn: (weeklyQuotas: WeeklyQuotas) => updateMember((member as MemberSummary).id, { weeklyQuotas }),
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: queryKeys.members.root })
      onClose()
    },
    onError: () => toast.error(t('usersChangeFailed')),
  })

  function submit(event: FormEvent) {
    event.preventDefault()
    const parsed = QUOTA_KINDS.map((kind) => [kind, parseQuota(values[kind])] as const)
    const wrong = parsed.filter(([, value]) => value === undefined).map(([kind]) => kind)
    setInvalid(wrong)
    if (!wrong.length) save.mutate(Object.fromEntries(parsed) as WeeklyQuotas)
  }

  return (
    <Dialog open={member !== null} onOpenChange={(open) => (open ? undefined : onClose())}>
      <DialogContent className="sm:max-w-md">
        <form noValidate onSubmit={submit} className="flex flex-col gap-4">
          <DialogHeader>
            <DialogTitle>{t('usersQuotaTitle', { name: member?.name ?? '' })}</DialogTitle>
            <DialogDescription>{t('usersQuotaLead')}</DialogDescription>
          </DialogHeader>
          <div className="grid grid-cols-2 gap-4">
            {QUOTA_KINDS.map((kind) => (
              <Field key={kind} data-invalid={invalid.includes(kind) ? true : undefined}>
                <FieldLabel htmlFor={`quota-${kind}`}>{t(`usersQuotaKind_${kind}`)}</FieldLabel>
                <Input
                  id={`quota-${kind}`}
                  inputMode="numeric"
                  placeholder={t('usersQuotaNone')}
                  value={values[kind]}
                  onChange={(event) => setValues({ ...values, [kind]: event.target.value })}
                  aria-invalid={invalid.includes(kind) ? true : undefined}
                  autoComplete="off"
                />
                {invalid.includes(kind) ? <FieldError>{t('usersQuotaInvalid')}</FieldError> : null}
              </Field>
            ))}
          </div>
          <DialogFooter>
            <Button type="button" variant="secondary" onClick={onClose}>
              {t('cancel')}
            </Button>
            <Button type="submit" disabled={save.isPending}>
              {t('save')}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  )
}

function quotaFields(quotas: WeeklyQuotas | undefined): Record<RequestKind, string> {
  return Object.fromEntries(
    QUOTA_KINDS.map((kind) => [
      kind,
      quotas?.[kind] === null || quotas?.[kind] === undefined ? '' : String(quotas[kind]),
    ]),
  ) as Record<RequestKind, string>
}

function parseQuota(value: string): number | null | undefined {
  const trimmed = value.trim()
  if (!trimmed) return null
  if (!/^\d+$/.test(trimmed)) return undefined
  const quota = Number(trimmed)
  return quota <= MAX_WEEKLY_QUOTA ? quota : undefined
}

export function RemoveMemberDialog({
  member,
  onClose,
  onRemoved,
}: {
  member: Pick<MemberSummary, 'id' | 'name'> | null
  onClose: () => void
  onRemoved: () => void
}) {
  const { t } = useTranslation()
  const queryClient = useQueryClient()
  const remove = useMutation({
    mutationFn: () => removeMember((member as MemberSummary).id),
    onSuccess: async () => {
      toast.success(t('usersRemoved', { name: member?.name ?? '' }))
      onRemoved()
      await queryClient.invalidateQueries({ queryKey: queryKeys.members.root })
    },
    onError: () => toast.error(t('usersChangeFailed')),
  })

  return (
    <Dialog open={member !== null} onOpenChange={(open) => (open ? undefined : onClose())}>
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>{t('usersRemoveConfirmTitle', { name: member?.name ?? '' })}</DialogTitle>
          <DialogDescription>{t('usersRemoveConfirmLead', { name: member?.name ?? '' })}</DialogDescription>
        </DialogHeader>
        <DialogFooter>
          <Button type="button" variant="secondary" onClick={onClose}>
            {t('cancel')}
          </Button>
          <Button type="button" variant="destructive" disabled={remove.isPending} onClick={() => remove.mutate()}>
            {t('usersRemove')}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
