import type { LibraryDeps } from './deps'
import { claimMetadataRead } from './metadata-read-lease'

const PAGES_OF_EIGHT_TRACKS_PER_RUN = 16

// [spec: jellyfin/track-duration]
export async function backfillAudioRuntimes(
  deps: Pick<LibraryDeps, 'libraryCatalog' | 'leases' | 'storagesRepo'>,
): Promise<{ updated: number }> {
  const backfill = deps.libraryCatalog.backfillAudioRuntimes
  if (!backfill || !deps.storagesRepo) return { updated: 0 }
  const release = await claimMetadataRead(deps.leases, 'library-audio-runtime-backfill')
  if (!release) return { updated: 0 }
  let updated = 0
  let pages = 0
  try {
    for (const storage of await deps.storagesRepo.listEnabled()) {
      let after: string | undefined
      do {
        if (pages++ >= PAGES_OF_EIGHT_TRACKS_PER_RUN) return { updated }
        const page = await backfill(storage.id, after)
        updated += page.updated
        after = page.next
      } while (after)
    }
    return { updated }
  } finally {
    await release()
  }
}
