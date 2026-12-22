import { readBoundedBody } from './bounded-body'

export interface ByteRange {
  offset: number
  length: number
}

export const rangeHeader = ({ offset, length }: ByteRange) => `bytes=${offset}-${offset + length - 1}`

export async function rangeBytes(
  response: Response,
  { offset, length }: ByteRange,
  sizeBytes: number,
): Promise<Uint8Array | null> {
  const answered = `bytes ${offset}-${offset + length - 1}/${sizeBytes}`
  if (response.status !== 206 || response.headers.get('content-range') !== answered) {
    await response.body?.cancel()
    return null
  }
  const bytes = await readBoundedBody(response, length)
  return bytes.byteLength === length ? bytes : null
}
