import { ServerOff } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import { Link } from 'react-router'
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert'
import { buttonVariants } from '@/components/ui/button'

export function DownloaderSetupLink() {
  const { t } = useTranslation()
  return (
    <Link to="/admin/downloaders" className={buttonVariants({ variant: 'secondary', size: 'sm' })}>
      {t('downloaderSetUp')}
    </Link>
  )
}

export function DownloaderMissingNotice({ className }: { className?: string }) {
  const { t } = useTranslation()
  return (
    <Alert role="status" className={className}>
      <ServerOff />
      <AlertTitle>{t('downloaderMissingTitle')}</AlertTitle>
      <AlertDescription>{t('downloaderMissingBody')}</AlertDescription>
      <div className="col-start-2 mt-2">
        <DownloaderSetupLink />
      </div>
    </Alert>
  )
}
