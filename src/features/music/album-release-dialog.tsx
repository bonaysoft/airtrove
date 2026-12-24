import { useMemo } from 'react'
import { useMusicAlbumPage } from '@/shared/lib/hooks/use-resource-queries'
import { getMusicReleaseSearchContext } from '@/shared/lib/release-search-context'
import { ReleaseSearchRunDialog } from '@/shared/ui/release-search-run-dialog'

export function AlbumReleaseDialog({
  albumKey,
  requestId,
  onClose,
}: {
  albumKey: string
  requestId?: string
  onClose: () => void
}) {
  const { album } = useMusicAlbumPage(albumKey)
  const context = useMemo(() => (album ? getMusicReleaseSearchContext(album) : null), [album])
  if (!context) return null
  return <ReleaseSearchRunDialog context={context} requestId={requestId} onClose={onClose} />
}
