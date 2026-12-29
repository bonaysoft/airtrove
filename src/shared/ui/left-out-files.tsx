import type { LeftOutFile } from '@shared/types/acquisition'
import { useTranslation } from 'react-i18next'

export function LeftOutFileList({ files }: { files: LeftOutFile[] }) {
  const { t } = useTranslation()
  return (
    <ul aria-label={t('downloadLeftOutTitle')} className="mt-2 space-y-1.5">
      {files.map((file) => (
        <li key={file.path} className="flex flex-col gap-0.5 sm:flex-row sm:items-baseline sm:gap-3">
          <span className="min-w-0 break-all font-mono text-xs">{file.path}</span>
          <span className="shrink-0 text-muted-foreground text-xs">{t(`downloadLeftOutReason_${file.reason}`)}</span>
        </li>
      ))}
    </ul>
  )
}
