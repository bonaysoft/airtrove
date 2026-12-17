import type { RequestMetadataProblem } from '@shared/types/requests'

interface MetadataProblem {
  status: 404 | 502
  type: RequestMetadataProblem
  title: string
  detail: string
}

export function metadataProblem(error: { status: number; code?: string; message: string }): MetadataProblem | null {
  if (error.code === 'provider-unavailable') {
    return {
      status: 502,
      type: 'request-source-off',
      title: 'The metadata source is turned off',
      detail: 'The source for this item is turned off. An administrator can turn it on in Settings › Metadata.',
    }
  }
  if (error.status === 404) {
    return {
      status: 404,
      type: 'request-item-unknown',
      title: 'The item is not known to its source',
      detail: error.message,
    }
  }
  return null
}
