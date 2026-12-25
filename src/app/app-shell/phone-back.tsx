import { ArrowLeft } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import { Link } from 'react-router'
import { useLeaveBack } from '@/shared/lib/hooks/use-leave-back'
import { useCompactLayout } from '@/shared/lib/hooks/use-media-query'

export function PhoneBack({ to }: { to: string }) {
  const { t } = useTranslation()
  const leaveBack = useLeaveBack()
  if (!useCompactLayout()) return null
  return (
    <Link
      to={to}
      onClick={leaveBack}
      aria-label={t('back')}
      className="-ml-1.5 grid size-[38px] shrink-0 place-items-center rounded-full text-ink transition-colors hover:bg-glass"
    >
      <ArrowLeft className="size-5" strokeWidth={1.8} aria-hidden="true" />
    </Link>
  )
}
