export class IdempotencyConflictError extends Error {}
export class ResourceNotFoundError extends Error {}
export class ResourceConflictError extends Error {}
export class ResourceUpstreamError extends Error {}
export class MetadataIncompleteError extends ResourceUpstreamError {}
export class UpstreamNotFoundError extends ResourceUpstreamError {}
export class ResourceUnavailableError extends Error {}
export class DownloadManagementUnsupportedError extends ResourceConflictError {}
export class DownloadNotTerminalError extends ResourceConflictError {}

export class NoArchivableFilesError extends ResourceConflictError {
  constructor() {
    super('The download has no media files to archive.')
  }
}

export const DEFAULT_METADATA_RETRY_AFTER_SECONDS = 60

export class MetadataPendingError extends Error {
  constructor(readonly retryAfterSeconds: number) {
    super(`This metadata is pending; try again in ${retryAfterSeconds} s.`)
    this.name = 'MetadataPendingError'
  }
}

export class MetadataBusyError extends Error {
  constructor(readonly retryAfterSeconds: number) {
    super(`The metadata service is busy; try again in ${retryAfterSeconds} s.`)
    this.name = 'MetadataBusyError'
  }
}

export function rethrowAsMetadataBusy(error: unknown): never {
  if (error instanceof MetadataBusyError) throw error
  throw new MetadataBusyError(DEFAULT_METADATA_RETRY_AFTER_SECONDS)
}

export class StaleWriteError extends Error {
  constructor() {
    super('The resource changed after it was read.')
    this.name = 'StaleWriteError'
  }
}
