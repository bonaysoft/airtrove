import type { EmbeddedTrack } from '@shared/types/library'
import type { StoredFileAccess } from '../ports'
import { RangeSample, type SampleLimits } from './audio/sample'
import { readMatroska, readMatroskaLength } from './video/matroska'
import { readMp4Length, readMp4Tracks } from './video/mp4'

const VIDEO_LIMITS: SampleLimits = {
  window: 256 * 1024,
  maxRequests: 24,
  maxBytes: 4 * 1024 * 1024,
  label: 'video',
}

const VIDEO_EXTENSIONS = /\.(mkv|mk3d|webm|mp4|m4v|mov)$/iu

interface VideoFile {
  name: string
  sizeBytes: number
}

export async function readEmbeddedTracks(access: StoredFileAccess, file: VideoFile): Promise<EmbeddedTrack[] | null> {
  const video = await openVideo(access, file)
  if (!video) return null
  return video.container === 'matroska' ? readMatroska(video.sample) : readMp4Tracks(video.sample)
}

export async function readVideoLengthMs(access: StoredFileAccess, file: VideoFile): Promise<number | null> {
  const video = await openVideo(access, file)
  if (!video) return null
  return video.container === 'matroska' ? readMatroskaLength(video.sample) : readMp4Length(video.sample)
}

async function openVideo(
  access: StoredFileAccess,
  file: VideoFile,
): Promise<{ container: 'matroska' | 'mp4'; sample: RangeSample } | null> {
  if (access.kind === 'hls' || !VIDEO_EXTENSIONS.test(file.name)) return null
  if (!Number.isSafeInteger(file.sizeBytes) || file.sizeBytes < 8) return null
  const request = access.kind === 'redirect' ? { url: access.location, headers: {} } : access.request
  const sample = new RangeSample(request, file.sizeBytes, VIDEO_LIMITS)
  const header = await sample.read(0, Math.min(12, file.sizeBytes))
  if (!header || header.length < 8) return null
  if (header.readUInt32BE() === 0x1a45dfa3) return { container: 'matroska', sample }
  if (header.toString('latin1', 4, 8) === 'ftyp') return { container: 'mp4', sample }
  return null
}
