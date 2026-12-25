import { useTranslation } from 'react-i18next'
import { Navigate, Outlet, useLocation } from 'react-router'
import { FullPageLoading } from '@/app/app-shell/full-page-loading'
import { LiveConnection } from '@/app/app-shell/live-connection'
import { useSwipeGuard } from '@/app/app-shell/use-swipe-guard'
import { AuthContext, isAdminUser } from '@/app/providers/auth'
import { LibraryProvider } from '@/app/providers/library'
import {
  ChoosePasswordPage,
  ForgotPasswordPage,
  JoinPage,
  LoginPage,
  ResetPasswordPage,
  SetupPage,
} from '@/features/auth/auth-pages'
import { useSession } from '@/shared/lib/identity'
import { Button } from '@/shared/ui/button'
import { Card } from '@/shared/ui/card'

const SIGNED_OUT_PATHS = new Set(['/login', '/forgot-password', '/reset-password', '/join'])

export function AuthGate() {
  const { t } = useTranslation()
  const location = useLocation()
  const session = useSession()
  useSwipeGuard()
  if (session.isPending) return <FullPageLoading />
  if (session.isError) {
    return (
      <main className="flex min-h-dvh items-center justify-center bg-muted/40 p-4">
        <Card className="w-full max-w-sm space-y-4 p-6" role="alert">
          <div>
            <h1 className="font-semibold text-lg">{t('sessionUnavailableTitle')}</h1>
            <p className="text-muted-foreground text-sm">{t('sessionUnavailableBody')}</p>
          </div>
          <Button type="button" onClick={() => session.refetch()}>
            {t('tryAgain')}
          </Button>
        </Card>
      </main>
    )
  }
  const { user, setupRequired, passwordReset } = session.data
  if (!user) {
    if (setupRequired) return <SetupPage />
    if (location.pathname === '/forgot-password') return <ForgotPasswordPage passwordReset={passwordReset} />
    if (location.pathname === '/reset-password') return <ResetPasswordPage />
    if (location.pathname === '/join') return <JoinPage />
    if (location.pathname !== '/login') return <Navigate to="/login" replace state={{ from: location.pathname }} />
    return <LoginPage />
  }
  if (user.mustChangePassword) return <ChoosePasswordPage />
  if (SIGNED_OUT_PATHS.has(location.pathname)) {
    const from = (location.state as { from?: unknown } | null)?.from
    return <Navigate to={typeof from === 'string' ? from : '/'} replace />
  }
  return (
    <AuthContext.Provider
      value={{
        user,
        isAdmin: isAdminUser(user),
        refreshSession: async () => {
          await session.refetch()
        },
      }}
    >
      <LiveConnection userId={user.id} />
      <LibraryProvider>
        <Outlet />
      </LibraryProvider>
    </AuthContext.Provider>
  )
}
