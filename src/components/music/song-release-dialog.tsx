import { useMemo } from 'react'
import { ReleaseSearchRunDialog } from '@/components/release-search-run-dialog'
import { getSongReleaseSearchContext, type SongReleaseSearchSubject } from '@/lib/release-search-context'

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
