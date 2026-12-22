import type { EmbeddedTrack } from '@shared/types/library'
import type { StoredFileAccess } from '../ports'
import { RangeSample, type SampleLimits } from './audio/sample'
import { readMatroska } from './video/matroska'
import { readMp4Tracks } from './video/mp4'

const VIDEO_LIMITS: SampleLimits = {
  window: 256 * 1024,
  maxRequests: 24,
  maxBytes: 4 * 1024 * 1024,
  label: 'video',
}

const VIDEO_EXTENSIONS = /\.(mkv|mk3d|webm|mp4|m4v|mov)$/iu

export async function readEmbeddedTracks(
  access: StoredFileAccess,
  file: { name: string; sizeBytes: number },
): Promise<EmbeddedTrack[] | null> {
  if (access.kind === 'hls' || !VIDEO_EXTENSIONS.test(file.name)) return null
  if (!Number.isSafeInteger(file.sizeBytes) || file.sizeBytes < 8) return null
  const request = access.kind === 'redirect' ? { url: access.location, headers: {} } : access.request
  const sample = new RangeSample(request, file.sizeBytes, VIDEO_LIMITS)
  const header = await sample.read(0, Math.min(12, file.sizeBytes))
  if (!header || header.length < 8) return null
  if (header[0] === 0x1a && header[1] === 0x45 && header[2] === 0xdf && header[3] === 0xa3) return readMatroska(sample)
  if (header.toString('latin1', 4, 8) === 'ftyp') return readMp4Tracks(sample)
  return null
}
