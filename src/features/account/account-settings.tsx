import type { MetadataLanguage } from '@shared/types/metadata'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import dayjs from 'dayjs'
import { Captions, Globe, KeyRound, LogOut, MonitorSmartphone, Plus, SunMoon, Trash2, UserRound } from 'lucide-react'
import { type FormEvent, type ReactNode, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { useNavigate } from 'react-router'
import { toast } from 'sonner'
import { isAdminUser, useAuth } from '@/app/providers/auth'
import { getMemberMetadataPreferences, setMemberMetadataPreferences } from '@/shared/api/account'
import { authClient } from '@/shared/lib/auth-client'
import { useInterfaceLanguageChoice } from '@/shared/lib/hooks/use-interface-language'
import { sessionQueryKey, signOut } from '@/shared/lib/identity'
import { type ThemePreference, useThemePreference } from '@/shared/lib/theme'
import { cn } from '@/shared/lib/utils'
import { Button } from '@/shared/ui/button'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/shared/ui/dialog'
import { Field, FieldDescription, FieldError, FieldLabel } from '@/shared/ui/field'
import { Input } from '@/shared/ui/input'

const passkeysQueryKey = ['account', 'passkeys'] as const
const sessionsQueryKey = ['account', 'sessions'] as const
const displayLanguageQueryKey = ['account', 'display-language'] as const

export function AccountSettings() {
  const { t } = useTranslation()
  const { user } = useAuth()
  return (
    <SettingsCard>
      <Row icon={<UserRound />} title={user.name}>
        {user.email} · {isAdminUser(user) ? t('administrator') : t('standardUser')}
      </Row>
      <AppearanceRow />
      <InterfaceLanguageRow />
      <DisplayLanguageRow />
      <PasswordRow />
      <PasskeysRow />
      <DevicesRow />
    </SettingsCard>
  )
}

export const settingsButtonClassName =
  'inline-flex h-[30px] shrink-0 items-center gap-1.5 whitespace-nowrap rounded-[7px] bg-glass-hover px-2.5 font-semibold text-[13px] text-ink transition-colors hover:bg-ink/20 disabled:pointer-events-none disabled:opacity-40 [&_svg]:size-3.5'

export function SettingsCard({ children, className }: { children: ReactNode; className?: string }) {
  return <div className={cn('divide-y divide-line overflow-hidden rounded-[14px] bg-glass', className)}>{children}</div>
}

const THEME_CHOICES: { value: ThemePreference; label: 'appearanceSystem' | 'appearanceLight' | 'appearanceDark' }[] = [
  { value: 'system', label: 'appearanceSystem' },
  { value: 'light', label: 'appearanceLight' },
  { value: 'dark', label: 'appearanceDark' },
]

function AppearanceRow() {
  const { t } = useTranslation()
  const [preference, setPreference] = useThemePreference()
  return (
    <Row
      icon={<SunMoon />}
      title={t('appearanceTitle')}
      actions={
        <Segmented
          name="appearance"
          legend={t('appearanceTitle')}
          value={preference}
          choices={THEME_CHOICES.map((choice) => ({ value: choice.value, label: t(choice.label) }))}
          onChange={setPreference}
        />
      }
    >
      {t('appearanceDescription')}
    </Row>
  )
}

function InterfaceLanguageRow() {
  const { t } = useTranslation()
  const [value, setValue] = useInterfaceLanguageChoice()
  return (
    <Row
      icon={<Globe />}
      title={t('interfaceLanguageTitle')}
      actions={
        <Segmented
          name="interface-language"
          legend={t('interfaceLanguageTitle')}
          value={value}
          choices={[
            { value: 'browser', label: t('interfaceLanguageBrowser') },
            { value: 'en-US', label: 'English', lang: 'en-US' },
            { value: 'zh-CN', label: '中文', lang: 'zh-CN' },
          ]}
          onChange={setValue}
        />
      }
    >
      {t('interfaceLanguageDescription')}
    </Row>
  )
}

type DisplayLanguageChoice = MetadataLanguage | 'default'

function DisplayLanguageRow() {
  const { t } = useTranslation()
  const queryClient = useQueryClient()
  const preferences = useQuery({ queryKey: displayLanguageQueryKey, queryFn: getMemberMetadataPreferences })
  const save = useMutation({
    mutationFn: (choice: DisplayLanguageChoice) =>
      setMemberMetadataPreferences({ language: choice === 'default' ? null : choice }),
    onSuccess: async (next) => {
      queryClient.setQueryData(displayLanguageQueryKey, next)
      await queryClient.invalidateQueries({
        predicate: (query) => query.queryKey[0] !== sessionQueryKey[0] && query.queryKey[0] !== 'account',
      })
    },
    onError: () => toast.error(t('displayLanguageSaveFailed')),
  })
  const saved: DisplayLanguageChoice = preferences.data?.language ?? 'default'
  const value = (save.isPending && save.variables) || saved
  return (
    <Row
      icon={<Captions />}
      title={t('displayLanguageTitle')}
      actions={
        <Segmented
          name="display-language"
          legend={t('displayLanguageTitle')}
          value={value}
          disabled={!preferences.isSuccess}
          choices={[
            { value: 'default', label: t('displayLanguageDefault') },
            { value: 'en-US', label: 'English', lang: 'en-US' },
            { value: 'zh-CN', label: '中文', lang: 'zh-CN' },
            { value: 'original', label: t('metadataLanguageOriginal') },
          ]}
          onChange={(choice) => save.mutate(choice)}
        />
      }
    >
      {t('displayLanguageDescription')}
    </Row>
  )
}

function Segmented<T extends string>({
  name,
  legend,
  value,
  choices,
  disabled,
  onChange,
}: {
  name: string
  legend: string
  value: T
  choices: { value: T; label: string; lang?: string }[]
  disabled?: boolean
  onChange: (value: T) => void
}) {
  return (
    <fieldset disabled={disabled} className="inline-flex flex-wrap rounded-[10px] bg-glass p-[3px] disabled:opacity-60">
      <legend className="sr-only">{legend}</legend>
      {choices.map((choice) => (
        <label
          key={choice.value}
          lang={choice.lang}
          className={cn(
            'grid h-8 cursor-pointer place-items-center rounded-lg px-3.5 font-semibold text-[13px] text-ink-2 transition-colors hover:text-ink has-focus-visible:outline-2 has-focus-visible:outline-brand',
            value === choice.value && 'bg-glass-hover text-ink',
          )}
        >
          <input
            type="radio"
            name={name}
            value={choice.value}
            checked={value === choice.value}
            onChange={() => onChange(choice.value)}
            className="sr-only"
          />
          {choice.label}
        </label>
      ))}
    </fieldset>
  )
}

export function Row({
  icon,
  title,
  children,
  actions,
}: {
  icon?: ReactNode
  title: ReactNode
  children?: ReactNode
  actions?: ReactNode
}) {
  return (
    <div
      className={cn(
        'flex flex-wrap items-center gap-4 py-4 pr-[18px] sm:flex-nowrap',
        icon ? 'pl-[18px]' : 'pl-[74px]',
      )}
    >
      {icon ? (
        <span className="grid size-10 flex-none place-items-center rounded-[10px] bg-glass-hover [&_svg]:size-[18px]">
          {icon}
        </span>
      ) : null}
      <div className="min-w-[min(12rem,100%)] flex-1">
        <b className="block font-semibold text-[15px]">{title}</b>
        {children ? <small className="mt-0.5 block text-[13px] text-ink-3">{children}</small> : null}
      </div>
      {actions ? <div className="flex flex-wrap items-center gap-2">{actions}</div> : null}
    </div>
  )
}

function PasswordRow() {
  const { t } = useTranslation()
  const [open, setOpen] = useState(false)
  const [current, setCurrent] = useState('')
  const [next, setNext] = useState('')
  const [errors, setErrors] = useState<{ current?: string; next?: string }>({})
  const queryClient = useQueryClient()

  const change = useMutation({
    mutationFn: async () => {
      const { error } = await authClient.changePassword({
        currentPassword: current,
        newPassword: next,
        revokeOtherSessions: true,
      })
      if (error) throw Object.assign(new Error(error.message ?? 'Failed to change the password.'), { code: error.code })
    },
    onSuccess: async () => {
      close()
      toast.success(t('accountPasswordChanged'))
      await queryClient.invalidateQueries({ queryKey: sessionsQueryKey })
    },
    onError: (error: Error & { code?: string }) =>
      setErrors(
        error.code === 'INVALID_PASSWORD'
          ? { current: t('accountCurrentPasswordWrong') }
          : { next: t('authSomethingWrong') },
      ),
  })

  function close() {
    setOpen(false)
    setCurrent('')
    setNext('')
    setErrors({})
  }

  function submit(event: FormEvent) {
    event.preventDefault()
    const found = {
      ...(current ? {} : { current: t('accountCurrentPasswordRequired') }),
      ...(next.length >= 8 ? {} : { next: t('authPasswordTooShort') }),
    }
    setErrors(found)
    if (!Object.keys(found).length) change.mutate()
  }

  return (
    <>
      <Row
        icon={<KeyRound />}
        title={t('authPassword')}
        actions={
          <Button type="button" variant="secondary" size="sm" onClick={() => setOpen(true)}>
            {t('accountChangePassword')}
          </Button>
        }
      />
      <Dialog open={open} onOpenChange={(value) => (value ? setOpen(true) : close())}>
        <DialogContent className="sm:max-w-md">
          <form noValidate onSubmit={submit} className="flex flex-col gap-4">
            <DialogHeader>
              <DialogTitle>{t('accountChangePassword')}</DialogTitle>
              <DialogDescription>{t('accountChangePasswordLead')}</DialogDescription>
            </DialogHeader>
            <Field data-invalid={errors.current ? true : undefined}>
              <FieldLabel htmlFor="current-password">{t('accountCurrentPassword')}</FieldLabel>
              <Input
                id="current-password"
                type="password"
                autoComplete="current-password"
                value={current}
                onChange={(event) => setCurrent(event.target.value)}
                aria-invalid={errors.current ? true : undefined}
              />
              {errors.current ? <FieldError>{errors.current}</FieldError> : null}
            </Field>
            <Field data-invalid={errors.next ? true : undefined}>
              <FieldLabel htmlFor="new-password">{t('authNewPassword')}</FieldLabel>
              <Input
                id="new-password"
                type="password"
                autoComplete="new-password"
                value={next}
                onChange={(event) => setNext(event.target.value)}
                aria-invalid={errors.next ? true : undefined}
              />
              {errors.next ? (
                <FieldError>{errors.next}</FieldError>
              ) : (
                <FieldDescription>{t('authPasswordHint')}</FieldDescription>
              )}
            </Field>
            <DialogFooter>
              <Button type="button" variant="secondary" onClick={close}>
                {t('cancel')}
              </Button>
              <Button type="submit" disabled={change.isPending}>
                {t('save')}
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>
    </>
  )
}

export function deviceName(userAgent: string): string {
  const platforms: Array<[RegExp, string]> = [
    [/iPhone/, 'iPhone'],
    [/iPad/, 'iPad'],
    [/Android/, 'Android'],
    [/Mac OS X|Macintosh/, 'Mac'],
    [/Windows/, 'Windows'],
    [/CrOS/, 'Chromebook'],
    [/Linux/, 'Linux'],
  ]
  const platform = platforms.find(([pattern]) => pattern.test(userAgent))?.[1]
  const browsers: Array<[RegExp, string]> = [
    [/Edg\//, 'Edge'],
    [/Firefox\//, 'Firefox'],
    [/Chrome\//, 'Chrome'],
    [/Safari\//, 'Safari'],
  ]
  const browser = browsers.find(([pattern]) => pattern.test(userAgent))?.[1]
  return [platform, browser].filter(Boolean).join(' · ') || 'Browser'
}

function PasskeysRow() {
  const { t } = useTranslation()
  const queryClient = useQueryClient()
  const [removing, setRemoving] = useState<{ id: string; name: string } | null>(null)
  const passkeys = useQuery({
    queryKey: passkeysQueryKey,
    queryFn: async () => {
      const { data, error } = await authClient.passkey.listUserPasskeys()
      if (error) throw new Error(error.message ?? 'Failed to list passkeys.')
      return data
    },
  })
  const refresh = () => queryClient.invalidateQueries({ queryKey: passkeysQueryKey })

  const add = useMutation({
    mutationFn: async () => {
      const { error } = await authClient.passkey.addPasskey({ name: deviceName(navigator.userAgent) })
      if (error) {
        throw Object.assign(new Error(error.message ?? 'Failed to add the passkey.'), {
          code: 'code' in error ? error.code : undefined,
        })
      }
    },
    onSuccess: async () => {
      toast.success(t('accountPasskeyAdded'))
      await refresh()
    },
    onError: (error: Error & { code?: string }) => {
      if (error.code === 'ERROR_CEREMONY_ABORTED' || error.code === 'AUTH_CANCELLED') return
      toast.error(
        error.code === 'SESSION_NOT_FRESH' ? t('accountPasskeyNeedsFreshSignIn') : t('accountPasskeyAddFailed'),
      )
    },
  })

  const remove = useMutation({
    mutationFn: async (id: string) => {
      const { error } = await authClient.passkey.deletePasskey({ id })
      if (error) throw new Error(error.message ?? 'Failed to remove the passkey.')
    },
    onSuccess: async () => {
      setRemoving(null)
      await refresh()
    },
    onError: () => toast.error(t('authSomethingWrong')),
  })

  const items = passkeys.data ?? []
  return (
    <>
      <Row
        icon={<KeyRound />}
        title={t('accountPasskeys')}
        actions={
          <Button type="button" variant="secondary" size="sm" disabled={add.isPending} onClick={() => add.mutate()}>
            <Plus data-icon="inline-start" />
            {t('accountAddPasskey')}
          </Button>
        }
      >
        {t('accountPasskeysLead')}
      </Row>
      {items.map((item) => (
        <Row
          key={item.id}
          title={item.name || t('accountPasskeyUnnamed')}
          actions={
            <Button
              type="button"
              variant="ghost"
              size="sm"
              onClick={() => setRemoving({ id: item.id, name: item.name || t('accountPasskeyUnnamed') })}
            >
              <Trash2 data-icon="inline-start" />
              {t('remove')}
            </Button>
          }
        >
          {t('accountAddedOn', { date: dayjs(item.createdAt).format('YYYY-MM-DD') })}
        </Row>
      ))}
      <Dialog open={removing !== null} onOpenChange={(open) => (open ? undefined : setRemoving(null))}>
        <DialogContent className="sm:max-w-md">
          <DialogHeader>
            <DialogTitle>{t('accountRemovePasskeyTitle', { name: removing?.name ?? '' })}</DialogTitle>
            <DialogDescription>{t('accountRemovePasskeyLead')}</DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button type="button" variant="secondary" onClick={() => setRemoving(null)}>
              {t('cancel')}
            </Button>
            <Button
              type="button"
              variant="destructive"
              disabled={remove.isPending}
              onClick={() => removing && remove.mutate(removing.id)}
            >
              {t('remove')}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  )
}

function DevicesRow() {
  const { t, i18n } = useTranslation()
  const dayjsLocale = i18n.language.toLowerCase().startsWith('zh') ? 'zh-cn' : 'en'
  const navigate = useNavigate()
  const queryClient = useQueryClient()
  const sessions = useQuery({
    queryKey: sessionsQueryKey,
    queryFn: async () => {
      const [listed, current] = await Promise.all([authClient.listSessions(), authClient.getSession()])
      if (listed.error) throw new Error(listed.error.message ?? 'Failed to list sessions.')
      const currentId = current.data?.session.id
      return listed.data.map((session) => ({
        id: session.id,
        device: deviceName(session.userAgent ?? ''),
        current: session.id === currentId,
        lastActive: session.updatedAt,
      }))
    },
  })

  const signOutOthers = useMutation({
    mutationFn: async () => {
      const { error } = await authClient.revokeOtherSessions()
      if (error) throw new Error(error.message ?? 'Failed to sign out other devices.')
    },
    onSuccess: async () => {
      toast.success(t('accountOthersSignedOut'))
      await queryClient.invalidateQueries({ queryKey: sessionsQueryKey })
    },
    onError: () => toast.error(t('authSomethingWrong')),
  })

  async function signOutHere() {
    await signOut()
    await queryClient.invalidateQueries({ queryKey: sessionQueryKey })
    navigate('/login', { replace: true })
  }

  const items = sessions.data ?? []
  return (
    <>
      <Row
        icon={<MonitorSmartphone />}
        title={t('accountDevices')}
        actions={
          <>
            <Button
              type="button"
              variant="secondary"
              size="sm"
              disabled={signOutOthers.isPending || items.length < 2}
              onClick={() => signOutOthers.mutate()}
            >
              {t('accountSignOutOthers')}
            </Button>
            <Button type="button" variant="secondary" size="sm" onClick={() => void signOutHere()}>
              <LogOut data-icon="inline-start" />
              {t('signOut')}
            </Button>
          </>
        }
      >
        {t('accountDevicesCount', { count: items.length })}
      </Row>
      {items.map((item) => (
        <Row key={item.id} title={item.current ? t('accountThisDevice', { device: item.device }) : item.device}>
          {t('accountLastActive', { when: dayjs(item.lastActive).locale(dayjsLocale).fromNow() })}
        </Row>
      ))}
    </>
  )
}
