import { useMemo } from 'react'
import { getSongReleaseSearchContext, type SongReleaseSearchSubject } from '@/shared/lib/release-search-context'
import { ReleaseSearchRunDialog } from '@/shared/ui/release-search-run-dialog'

export function SongReleaseDialog({
  song: { mediaKey, title, artists, coverUrl },
  requestId,
  onClose,
}: {
  song: SongReleaseSearchSubject
  requestId?: string
  onClose: () => void
}) {
  const names = artists.join('\n')
  const context = useMemo(
    () => getSongReleaseSearchContext({ mediaKey, title, artists: names.split('\n'), coverUrl }),
    [mediaKey, title, names, coverUrl],
  )
  return <ReleaseSearchRunDialog context={context} requestId={requestId} onClose={onClose} />
}
