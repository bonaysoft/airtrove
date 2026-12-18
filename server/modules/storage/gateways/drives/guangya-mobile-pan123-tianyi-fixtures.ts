import type { DriveContext } from './client'
import type { DriveUploadInput } from './upload'

export const MiB = 1024 * 1024
export const movie = { id: '42', folder: false, sizeBytes: 75, name: 'Film.mkv', revision: 'v1', extra: 'flag' }
export const input: DriveUploadInput = {
  parentId: '12',
  name: movie.name,
  objectKey: 'Movies/Film.mkv',
  totalBytes: movie.sizeBytes,
  partSizeBytes: MiB,
  hashes: { md5: 'ab'.repeat(16), sha256: 'ce'.repeat(32), cid: '01'.repeat(20), gcid: 'ef'.repeat(20) },
}
export const parts = [
  { partNumber: 1, etag: 'first' },
  { partNumber: 2, etag: 'second' },
]

export function upstream(credential: string, ...responses: unknown[]) {
  const calls: { url: URL; headers: Headers; method: string; body: string; redirect: RequestRedirect }[] = []
  const context: DriveContext = {
    credential,
    bucket: '',
    async fetch(input, init) {
      const request = new Request(input, init)
      calls.push({
        url: new URL(request.url),
        headers: request.headers,
        method: request.method,
        body: await request.text(),
        redirect: request.redirect,
      })
      const value = responses.shift()
      if (value instanceof Error) throw value
      if (value instanceof Response) return value
      if (typeof value === 'string') return new Response(value)
      return Response.json(value)
    },
  }
  return { context, calls }
}
