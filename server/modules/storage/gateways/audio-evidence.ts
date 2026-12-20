import type { StorageConfig, StorageGateway, StoredFile } from '../ports'
import { storedFileAccess } from '../usecases/stored-files'
import { readMp3 } from './audio/mp3'
import { readMp4 } from './audio/mp4'
import { AudioSample } from './audio/sample'
import type { AudioEvidence } from './audio/tags'
import { readFlac, readOgg } from './audio/vorbis'

export async function readAudioEvidence(
  gateway: StorageGateway,
  config: StorageConfig,
  file: StoredFile,
): Promise<AudioEvidence> {
  if (
    !Number.isSafeInteger(file.sizeBytes) ||
    file.sizeBytes <= 10 ||
    !/\.(flac|mp3|m4a|alac|ogg|oga|opus)$/i.test(file.name)
  )
    return {}
  const access = await storedFileAccess(gateway, config, file.key)
  if (!access) return {}
  const request = access.kind === 'redirect' ? { url: access.location, headers: {} } : access.request
  const sample = new AudioSample(request, file.sizeBytes)
  const header = await sample.read(0, 10)
  if (!header) return {}
  const tags: AudioEvidence = {}
  const magic = header.toString('latin1', 0, 4)
  if (magic === 'fLaC') await readFlac(sample, tags)
  else if (magic === 'OggS') await readOgg(sample, tags)
  else if (header.toString('latin1', 4, 8) === 'ftyp') await readMp4(sample, tags)
  else if (magic.startsWith('ID3') || header[0] === 0xff) await readMp3(sample, tags, header)
  return tags
}
