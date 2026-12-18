import type { DownloadUploadPartGrant } from '@shared/types/storage'
import type { DriveHashes } from '../../ports'
import type { DriveContext } from './client'

export { type DriveHashes, DriveProofRequired } from '../../ports'

export interface DriveUploadInput {
  parentId: string
  name: string
  objectKey: string
  totalBytes: number
  partSizeBytes: number
  hashes: DriveHashes
}

export interface DriveUploadStart {
  state: unknown
  partSizeBytes?: number
  uploadedParts?: DrivePart[]
  instant?: boolean
  resultEtag?: string
}

export interface DrivePart {
  partNumber: number
  etag: string
}

export interface DriveUploader {
  start(input: DriveUploadInput): Promise<DriveUploadStart>
  grants?(state: unknown, partNumbers: number[]): Promise<DownloadUploadPartGrant[]>
  complete(state: unknown, parts: DrivePart[]): Promise<string | null>
  abort?(state: unknown): Promise<void>
  sendPart?(state: unknown, partNumber: number, body: ReadableStream<Uint8Array>, size: number): Promise<string>
}

export type UploadFactory = (context: DriveContext) => DriveUploader
