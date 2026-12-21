import type { ReleaseSearchEvent } from '@shared/fulfilment-rules'
import type { ReleaseFull } from '@shared/types/acquisition'

export const STREAMED = { Accept: 'application/x-ndjson' }

export async function readStreamedSearch(response: Response) {
  const lines: ReleaseSearchEvent[] = []
  let rest = ''
  for await (const chunk of response.body!.pipeThrough(new TextDecoderStream())) {
    const parts = (rest + chunk).split('\n')
    rest = parts.pop() ?? ''
    for (const part of parts) if (part) lines.push(JSON.parse(part) as ReleaseSearchEvent)
  }
  const progress = lines.flatMap((line) => (line.type === 'progress' ? [line] : []))
  const last = lines.at(-1)
  return {
    lines,
    items: progress.flatMap((line) => line.items) as ReleaseFull[],
    failedSources: progress.flatMap((line) => line.failedSources),
    search: last?.type === 'done' ? last.search : undefined,
    last,
  }
}
