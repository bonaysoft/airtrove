import { MusicProviderError } from '@server/modules/metadata'
import { musicSourceUrl } from '@shared/music-source'
import type { MusicIdSource, MusicIdType } from '@shared/types/metadata'
import type { MusicSourceItem } from '@shared/types/views'
import type { Deps } from './deps'

export async function getMusicSourceItem(
  deps: { musicIds?: Pick<NonNullable<Deps['musicIds']>, 'match'> },
  source: MusicIdSource,
  type: MusicIdType,
  id: string,
): Promise<MusicSourceItem> {
  const unavailable = new MusicProviderError('AirMeta cannot be reached.', 502, 'AIRMETA_UNAVAILABLE')
  if (!deps.musicIds) throw unavailable
  const [match] = await deps.musicIds.match([{ source, type, id }]).catch(() => {
    throw unavailable
  })
  if (match === undefined) throw unavailable
  if (match === null) throw new MusicProviderError('Music resource not found.', 404, 'NOT_FOUND')
  return { source, type, id, ...match, sourceUrl: musicSourceUrl(source, type, id) }
}
