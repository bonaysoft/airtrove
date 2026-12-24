import { useQuery, useQueryClient } from '@tanstack/react-query'
import { KeyRound } from 'lucide-react'
import { type FormEvent, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { Link, useLocation, useNavigate } from 'react-router'
import { authClient } from '@/shared/lib/auth-client'
import {
  AuthRequestError,
  acceptInvitation,
  chooseOwnPassword,
  readInvitation,
  sessionQueryKey,
  setUpAdministrator,
} from '@/shared/lib/identity'
import { AuthField, AuthFoot, AuthForm, AuthLayout, AuthNotice, PasswordMeter, SubmitButton } from './auth-layout'

const MIN_PASSWORD_LENGTH = 8
const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/

function useRefreshSession() {
  const queryClient = useQueryClient()
  return () => queryClient.invalidateQueries({ queryKey: sessionQueryKey })
}

export function LoginPage() {
  const { t } = useTranslation()
  const location = useLocation()
  const refreshSession = useRefreshSession()
  const [email, setEmail] = useState('')
  const [password, setPassword] = useState('')
  const [failure, setFailure] = useState<'credentials' | 'locked' | 'removed' | 'passkey' | 'unknown' | null>(null)
  const [lockedEmail, setLockedEmail] = useState<string | null>(null)
  const [pending, setPending] = useState(false)
  const passwordChanged = (location.state as { passwordReset?: boolean } | null)?.passwordReset
  const locked = failure === 'locked' && lockedEmail === email.trim().toLowerCase()

  async function submit(event: FormEvent) {
    event.preventDefault()
    if (!email.trim() || !password) {
      setFailure('credentials')
      return
    }
    setPending(true)
    const { error } = await authClient.signIn.email({ email: email.trim(), password })
    setPending(false)
    if (!error) return refreshSession()
    if (error.status === 429) {
      setFailure('locked')
      setLockedEmail(email.trim().toLowerCase())
    } else if (error.code === 'BANNED_USER') {
      setFailure('removed')
    } else {
      setFailure(error.status === 401 ? 'credentials' : 'unknown')
    }
  }

  async function signInWithPasskey() {
    setFailure(null)
    const { error } = await authClient.signIn.passkey()
    if (!error) return refreshSession()
    const code = 'code' in error ? error.code : undefined
    if (code !== 'AUTH_CANCELLED' && code !== 'ERROR_CEREMONY_ABORTED') setFailure('passkey')
  }

  return (
    <AuthLayout title={t('authSignIn')}>
      {passwordChanged && !failure ? <AuthNotice tone="ok">{t('authResetDone')}</AuthNotice> : null}
      {failure === 'credentials' ? <AuthNotice tone="error">{t('authInvalidCredentials')}</AuthNotice> : null}
      {locked ? <AuthNotice tone="error">{t('authLocked')}</AuthNotice> : null}
      {failure === 'removed' ? <AuthNotice tone="error">{t('authRemoved')}</AuthNotice> : null}
      {failure === 'passkey' ? <AuthNotice tone="error">{t('authPasskeyFailed')}</AuthNotice> : null}
      {failure === 'unknown' ? <AuthNotice tone="error">{t('authSomethingWrong')}</AuthNotice> : null}
      <AuthForm onSubmit={submit}>
        <AuthField
          label={t('authEmail')}
          type="email"
          autoComplete="username webauthn"
          value={email}
          onChange={(event) => setEmail(event.target.value)}
          invalid={failure === 'credentials'}
        />
        <AuthField
          label={t('authPassword')}
          type="password"
          autoComplete="current-password"
          value={password}
          onChange={(event) => setPassword(event.target.value)}
          action={
            <Link to="/forgot-password" className="font-medium text-ink-3 hover:text-ink">
              {t('authForgot')}
            </Link>
          }
          invalid={failure === 'credentials'}
        />
        <SubmitButton pending={pending} disabled={locked}>
          {t('authSignIn')}
        </SubmitButton>
      </AuthForm>
      {locked ? null : (
        <>
          <div className="flex items-center gap-3 text-[12px] text-ink-3 before:h-px before:flex-1 before:bg-line after:h-px after:flex-1 after:bg-line">
            {t('authOr')}
          </div>
          <button
            type="button"
            onClick={() => void signInWithPasskey()}
            className="flex h-[46px] items-center justify-center gap-2.5 rounded-[11px] bg-ink/12 font-semibold text-[15px] hover:bg-glass-hover"
          >
            <KeyRound className="size-[18px]" aria-hidden />
            {t('authPasskeySignIn')}
          </button>
        </>
      )}
      <AuthFoot>{t('authNoAccount')}</AuthFoot>
    </AuthLayout>
  )
}

export function ForgotPasswordPage({ passwordReset }: { passwordReset: 'email' | 'administrator' }) {
  const { t } = useTranslation()
  const [email, setEmail] = useState('')
  const [sentTo, setSentTo] = useState<string | null>(null)
  const [invalid, setInvalid] = useState(false)
  const [failed, setFailed] = useState(false)
  const [pending, setPending] = useState(false)

  if (passwordReset === 'administrator') {
    return (
      <AuthLayout title={t('authResetTitle')}>
        <AuthNotice tone="neutral">{t('authNoMail')}</AuthNotice>
        <AuthFoot>
          <Link to="/login">{t('authBackToSignIn')}</Link>
        </AuthFoot>
      </AuthLayout>
    )
  }

  if (sentTo) {
    return (
      <AuthLayout title={t('authCheckMailTitle')}>
        <AuthNotice tone="ok">{t('authResetSent', { email: sentTo })}</AuthNotice>
        <AuthFoot>
          {t('authResendPrefix')}{' '}
          <button type="button" className="text-ink-2 hover:text-ink" onClick={() => setSentTo(null)}>
            {t('authResend')}
          </button>
          <br />
          <Link to="/login">{t('authBackToSignIn')}</Link>
        </AuthFoot>
      </AuthLayout>
    )
  }

  async function submit(event: FormEvent) {
    event.preventDefault()
    const address = email.trim()
    setInvalid(!EMAIL_PATTERN.test(address))
    if (!EMAIL_PATTERN.test(address)) return
    setPending(true)
    const { error } = await authClient.requestPasswordReset({ email: address, redirectTo: '/reset-password' })
    setPending(false)
    setFailed(Boolean(error))
    if (!error) setSentTo(address)
  }

  return (
    <AuthLayout title={t('authResetTitle')} lead={t('authResetLead')}>
      {failed ? <AuthNotice tone="error">{t('authSomethingWrong')}</AuthNotice> : null}
      <AuthForm onSubmit={submit}>
        <AuthField
          label={t('authEmail')}
          type="email"
          autoComplete="email"
          value={email}
          onChange={(event) => setEmail(event.target.value)}
          error={invalid ? t('authEmailInvalid') : undefined}
        />
        <SubmitButton pending={pending}>{t('authSendReset')}</SubmitButton>
      </AuthForm>
      <AuthFoot>
        <Link to="/login">{t('authBackToSignIn')}</Link>
      </AuthFoot>
    </AuthLayout>
  )
}

export function ResetPasswordPage() {
  const { t } = useTranslation()
  const navigate = useNavigate()
  const parameters = new URLSearchParams(useLocation().search)
  const token = parameters.get('token')
  const [password, setPassword] = useState('')
  const [tooShort, setTooShort] = useState(false)
  const [expired, setExpired] = useState(!token || parameters.has('error'))
  const [pending, setPending] = useState(false)

  if (expired) {
    return (
      <AuthLayout title={t('authNewPasswordTitle')}>
        <AuthNotice tone="error">{t('authResetExpired')}</AuthNotice>
        <AuthFoot>
          <Link to="/forgot-password">{t('authRequestNewLink')}</Link>
          <br />
          <Link to="/login">{t('authBackToSignIn')}</Link>
        </AuthFoot>
      </AuthLayout>
    )
  }

  async function submit(event: FormEvent) {
    event.preventDefault()
    setTooShort(password.length < MIN_PASSWORD_LENGTH)
    if (password.length < MIN_PASSWORD_LENGTH) return
    setPending(true)
    const { error } = await authClient.resetPassword({ newPassword: password, token: token as string })
    setPending(false)
    if (error) return setExpired(true)
    navigate('/login', { replace: true, state: { passwordReset: true } })
  }

  return (
    <AuthLayout title={t('authNewPasswordTitle')}>
      <AuthForm onSubmit={submit}>
        <AuthField
          label={t('authNewPassword')}
          type="password"
          autoComplete="new-password"
          value={password}
          onChange={(event) => setPassword(event.target.value)}
        />
        <PasswordMeter password={password} />
        <span className={tooShort ? 'text-danger text-[12px]' : 'text-[12px] text-ink-3'}>{t('authPasswordHint')}</span>
        <SubmitButton pending={pending}>{t('authSaveNewPassword')}</SubmitButton>
      </AuthForm>
    </AuthLayout>
  )
}

export function JoinPage() {
  const { t } = useTranslation()
  const refreshSession = useRefreshSession()
  const token = new URLSearchParams(useLocation().search).get('token')
  const invitation = useQuery({
    queryKey: ['invitation', token] as const,
    queryFn: () => readInvitation(token as string),
    enabled: Boolean(token),
    retry: false,
  })
  const [password, setPassword] = useState('')
  const [tooShort, setTooShort] = useState(false)
  const [spent, setSpent] = useState(false)
  const [pending, setPending] = useState(false)
  const open = invitation.data ?? null

  if (spent || invitation.isError || (invitation.isSuccess && !open)) {
    return (
      <AuthLayout title={t('authJoinTitle')}>
        <AuthNotice tone="error">{t('authJoinExpired')}</AuthNotice>
        <AuthFoot>
          {t('authJoinAskAdmin')}
          <br />
          <Link to="/login">{t('authBackToSignIn')}</Link>
        </AuthFoot>
      </AuthLayout>
    )
  }

  async function submit(event: FormEvent) {
    event.preventDefault()
    setTooShort(password.length < MIN_PASSWORD_LENGTH)
    if (password.length < MIN_PASSWORD_LENGTH) return
    setPending(true)
    try {
      await acceptInvitation(token as string, password)
      await refreshSession()
    } catch (failure) {
      if (failure instanceof AuthRequestError && failure.status === 404) setSpent(true)
      else setTooShort(false)
    } finally {
      setPending(false)
    }
  }

  return (
    <AuthLayout title={t('authJoinTitle')} lead={open ? t('authJoinLead', { email: open.email }) : undefined}>
      <AuthForm onSubmit={submit}>
        <AuthField
          label={t('authNewPassword')}
          type="password"
          autoComplete="new-password"
          value={password}
          onChange={(event) => setPassword(event.target.value)}
        />
        <PasswordMeter password={password} />
        <span className={tooShort ? 'text-danger text-[12px]' : 'text-[12px] text-ink-3'}>{t('authPasswordHint')}</span>
        <SubmitButton pending={pending} disabled={!open}>
          {t('authJoinSubmit')}
        </SubmitButton>
      </AuthForm>
    </AuthLayout>
  )
}

export function ChoosePasswordPage() {
  const { t } = useTranslation()
  const refreshSession = useRefreshSession()
  const [password, setPassword] = useState('')
  const [error, setError] = useState<string | undefined>()
  const [pending, setPending] = useState(false)

  async function submit(event: FormEvent) {
    event.preventDefault()
    if (password.length < MIN_PASSWORD_LENGTH) return setError(t('authPasswordTooShort'))
    setPending(true)
    try {
      await chooseOwnPassword(password)
      await refreshSession()
    } catch (failure) {
      setError(
        failure instanceof AuthRequestError && failure.code === 'same-password'
          ? t('authSamePassword')
          : t('authSomethingWrong'),
      )
    } finally {
      setPending(false)
    }
  }

  return (
    <AuthLayout title={t('authFirstTitle')} lead={t('authFirstLead')}>
      <AuthForm onSubmit={submit}>
        <AuthField
          label={t('authNewPassword')}
          type="password"
          autoComplete="new-password"
          value={password}
          onChange={(event) => setPassword(event.target.value)}
          error={error}
          hint={t('authFirstHint')}
        />
        <SubmitButton pending={pending}>{t('authSaveAndContinue')}</SubmitButton>
      </AuthForm>
    </AuthLayout>
  )
}

export function SetupPage() {
  const { t } = useTranslation()
  const navigate = useNavigate()
  const refreshSession = useRefreshSession()
  const [account, setAccount] = useState({ name: '', email: '', password: '' })
  const [errors, setErrors] = useState<Partial<Record<keyof typeof account | 'form', string>>>({})
  const [pending, setPending] = useState(false)

  async function submit(event: FormEvent) {
    event.preventDefault()
    const found = {
      ...(account.name.trim() ? {} : { name: t('authNameRequired') }),
      ...(EMAIL_PATTERN.test(account.email.trim()) ? {} : { email: t('authEmailInvalid') }),
      ...(account.password.length >= MIN_PASSWORD_LENGTH ? {} : { password: t('authPasswordTooShort') }),
    }
    setErrors(found)
    if (Object.keys(found).length) return
    setPending(true)
    try {
      await setUpAdministrator(account)
      await navigate('/onboarding', { replace: true })
      await refreshSession()
    } catch (failure) {
      if (failure instanceof AuthRequestError && failure.status === 409) await refreshSession()
      else setErrors({ form: t('authSomethingWrong') })
    } finally {
      setPending(false)
    }
  }

  const field = (key: keyof typeof account) => ({
    value: account[key],
    onChange: (event: { target: { value: string } }) =>
      setAccount((current) => ({ ...current, [key]: event.target.value })),
    error: errors[key],
  })

  return (
    <AuthLayout title={t('authSetupTitle')} lead={t('authSetupLead')}>
      {errors.form ? <AuthNotice tone="error">{errors.form}</AuthNotice> : null}
      <AuthForm onSubmit={submit}>
        <AuthField label={t('authName')} autoComplete="name" {...field('name')} />
        <AuthField label={t('authEmail')} type="email" autoComplete="email" {...field('email')} />
        <AuthField
          label={t('authPassword')}
          type="password"
          autoComplete="new-password"
          hint={t('authPasswordHint')}
          {...field('password')}
        />
        <SubmitButton pending={pending}>{t('authCreateAndEnter')}</SubmitButton>
      </AuthForm>
    </AuthLayout>
  )
}
