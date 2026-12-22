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

export interface DriveReceipt {
  fileId?: string
  resultEtag?: string | null
}

export interface DriveUploadStart extends DriveReceipt {
  state: unknown
  partSizeBytes?: number
  uploadedParts?: DrivePart[]
  instant?: boolean
}

export interface DrivePart {
  partNumber: number
  etag: string
}

export interface DrivePartHashStates {
  partSizeBytes: number
  sha1States: string[]
}

export interface DriveUploader {
  start(input: DriveUploadInput): Promise<DriveUploadStart>
  grants?(state: unknown, partNumbers: number[], hashStates?: DrivePartHashStates): Promise<DownloadUploadPartGrant[]>
  complete(state: unknown, parts: DrivePart[]): Promise<DriveReceipt>
  abort?(state: unknown): Promise<void>
  sendPart?(state: unknown, partNumber: number, body: ReadableStream<Uint8Array>, size: number): Promise<string>
}

export type UploadFactory = (context: DriveContext) => DriveUploader
