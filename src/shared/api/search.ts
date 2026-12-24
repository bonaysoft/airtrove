import { SEARCH_STREAM_TYPE, type SearchScope, searchGroupsFor, searchLineSchema } from '@shared/global-search'
import { apiResponse, query } from './client'

export async function* streamSearch(q: string, scope: SearchScope, language: string, signal: AbortSignal) {
  const response = await apiResponse(`/api/search${query({ q, scope, language })}`, 'Failed to search catalogs.', {
    signal,
    headers: { Accept: SEARCH_STREAM_TYPE },
  })
  const body = response.body
  if (!body || response.headers.get('content-type')?.split(';')[0] !== SEARCH_STREAM_TYPE) {
    throw new Error('Expected a search result stream.')
  }

  const pending = new Set(searchGroupsFor(scope))
  const reader = body.pipeThrough(new TextDecoderStream()).getReader()
  try {
    let buffer = ''
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      const lines = (buffer + value).split('\n')
      buffer = lines.pop() ?? ''
      for (const text of lines) {
        const line = searchLineSchema.parse(JSON.parse(text))
        if (!pending.delete(line.group)) throw new Error('Unexpected search group.')
        yield line
      }
    }
    if (buffer || pending.size) throw new Error('Incomplete search result stream.')
  } finally {
    await reader.cancel().catch(() => undefined)
    reader.releaseLock()
  }
}
