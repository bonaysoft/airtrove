import type { AcquisitionDeps } from '@server/modules/acquisition'

type Repo = AcquisitionDeps['releaseRefusalsRepo']
type Refusal = Parameters<Repo['record']>[0]

export function memoryReleaseRefusals(): Repo & { rows: Refusal[] } {
  const rows: Refusal[] = []
  const drop = (gone: (row: Refusal) => boolean) => {
    for (let at = rows.length - 1; at >= 0; at--) if (gone(rows[at])) rows.splice(at, 1)
  }
  return {
    rows,
    async record(refusal) {
      const scope = refusal.requestId === null ? 'mediaKey' : 'requestId'
      drop(
        (row) =>
          row.releaseKey === refusal.releaseKey &&
          (row.requestId === null) === (refusal.requestId === null) &&
          row[scope] === refusal[scope],
      )
      rows.push(refusal)
    },
    async listFor({ mediaKey, requestId }, now) {
      return rows.filter(
        (row) =>
          (row.requestId === null ? row.mediaKey === mediaKey : row.requestId === requestId) &&
          (row.expiresAt === null || row.expiresAt > now),
      )
    },
    async forgetFake({ mediaKey, releaseKey }) {
      drop((row) => row.requestId === null && row.mediaKey === mediaKey && row.releaseKey === releaseKey)
    },
  }
}
