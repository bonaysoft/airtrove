import { useTranslation } from 'react-i18next'
import { Link } from 'react-router'
import { InboxBell } from '@/app/app-shell/inbox-bell'
import { UserAvatar } from '@/app/app-shell/user-avatar'
import { useCompactLayout } from '@/shared/lib/hooks/use-media-query'

export function TopbarActions() {
  const { t } = useTranslation()
  const phone = useCompactLayout()
  return (
    <>
      <InboxBell />
      {phone ? (
        <Link
          to="/settings"
          aria-label={t('settings')}
          title={t('settings')}
          className="shrink-0 rounded-full bg-ground/45 backdrop-blur-[12px]"
        >
          <UserAvatar className="size-[38px] text-[14px]" />
        </Link>
      ) : null}
    </>
  )
}
