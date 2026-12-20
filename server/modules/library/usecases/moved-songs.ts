import { askOnce, type Metadata, readMusicRecording } from '@server/modules/metadata'
import type { Events, Leases } from '@server/modules/platform'
import { airMetaIdOf, airMetaKey } from '@shared/media-key'
import type { SongsRepo } from '../ports'
import { claimMetadataRead } from './metadata-read-lease'
import { identifySong } from './source-song-identity'

const JOINS_PER_RUN = 25

export async function joinSongsLeftByMovedFiles(
  deps: Pick<Metadata, 'musicDetail'> & { songsRepo: SongsRepo; events: Events; leases?: Leases },
): Promise<{ joined: number }> {
  const release = await claimMetadataRead(deps.leases, 'library-moved-song-join')
  if (!release) return { joined: 0 }
  let joined = 0
  try {
    for (const { itemId, songId } of await deps.songsRepo.listHeldOnMovedFiles()) {
      if (joined >= JOINS_PER_RUN) break
      const answer = await askOnce(() => readMusicRecording(deps, airMetaKey('song', songId)))
      const answered = answer && airMetaIdOf(answer.mediaKey, 'song')
      if (!answer || !answered) continue
      const left = await deps.songsRepo.listUnheldOf([answered, ...answer.idAliases])
      const albumKey = left.length > 0 ? (await deps.songsRepo.get(itemId))?.identity.albumKey : null
      if (!albumKey) continue
      for (const leftId of left) {
        await identifySong(deps, leftId, { songKey: answer.mediaKey, albumKey, songAliases: answer.idAliases })
        joined += 1
      }
    }
    return { joined }
  } finally {
    await release()
  }
}
