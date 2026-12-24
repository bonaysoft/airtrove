import type { DownloadFile } from '@shared/types/acquisition'
import { LoaderCircle } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import { VideoPlayer } from '@/features/player/video-player'
import { useDownloadFiles } from '@/shared/lib/hooks/use-download-task-queries'
import { formatBytes } from '@/shared/lib/utils'
import { Button } from '@/shared/ui/button'
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/shared/ui/dialog'

export function DownloadPlayerDialog({
  downloadId,
  title,
  fileIdx,
  onFileChange,
  onClose,
}: {
  downloadId: string
  title: string
  fileIdx: number | null
  onFileChange: (fileIdx: number) => void
  onClose: () => void
}) {
  const { t } = useTranslation()
  const files = useDownloadFiles(downloadId)
  const items = files.data ?? []
  const selected = items.find((file) => file.fileIdx === fileIdx) ?? largestFile(items)

  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent className="gap-3 sm:max-w-4xl">
        <DialogHeader>
          <DialogTitle className="line-clamp-1 pr-8">{title}</DialogTitle>
          <DialogDescription className="line-clamp-1">{selected?.path ?? t('playerPreparing')}</DialogDescription>
        </DialogHeader>
        {selected ? (
          <VideoPlayer key={selected.links.stream} src={selected.links.stream} label={selected.path} />
        ) : (
          <div
            data-theme="dark"
            className="flex aspect-video w-full items-center justify-center gap-2 rounded-lg bg-shade text-sm text-ink/72"
          >
            {files.error ? (
              t('playerUnavailable')
            ) : (
              <>
                <LoaderCircle className="size-4 animate-spin" />
                {t('playerPreparing')}
              </>
            )}
          </div>
        )}
        {items.length > 1 ? (
          <div className="flex flex-wrap gap-2">
            {items.map((file) => (
              <Button
                key={file.fileIdx}
                type="button"
                size="sm"
                variant={file.fileIdx === selected?.fileIdx ? 'default' : 'outline'}
                className="max-w-full"
                onClick={() => onFileChange(file.fileIdx)}
              >
                <span className="truncate">{file.path.split('/').pop()}</span>
                <span className="text-xs opacity-70">{formatBytes(file.sizeBytes)}</span>
              </Button>
            ))}
          </div>
        ) : null}
      </DialogContent>
    </Dialog>
  )
}

export function largestFile(files: DownloadFile[]): DownloadFile | undefined {
  return files.reduce<DownloadFile | undefined>(
    (best, file) => (!best || file.sizeBytes > best.sizeBytes ? file : best),
    undefined,
  )
}
