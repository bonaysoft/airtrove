import type { createDb } from '@server/db/client'
import { indexers } from '@server/db/schema'
import type { SecretSealer } from '@server/modules/platform'
import { and, eq } from 'drizzle-orm'

type Db = ReturnType<typeof createDb>

export class UnsealableCredentialsError extends Error {
  constructor(id: string) {
    super(`indexers row ${id} holds neither sealed credentials nor JSON.`)
    this.name = 'UnsealableCredentialsError'
  }
}

export function createCredentialSealing(db: Db, sealer: SecretSealer) {
  let sealing: Promise<number> | undefined

  async function sealUnsealed(): Promise<number> {
    const rows = await db.select({ id: indexers.id, value: indexers.credentialsEncrypted }).from(indexers)
    let sealed = 0
    for (const row of rows) {
      if (sealer.isSealed(row.value)) continue
      const changed = await db
        .update(indexers)
        .set({ credentialsEncrypted: await sealer.seal(parsePlain(row.id, row.value)) })
        .where(and(eq(indexers.id, row.id), eq(indexers.credentialsEncrypted, row.value)))
        .returning({ id: indexers.id })
      sealed += changed.length
    }
    return sealed
  }

  function parsePlain(id: string, value: string): unknown {
    try {
      return JSON.parse(value) as unknown
    } catch {
      throw new UnsealableCredentialsError(id)
    }
  }

  return {
    sealUnsealed,
    async open(id: string, value: string): Promise<Record<string, string>> {
      if (sealer.isSealed(value)) return (await sealer.open(value)) as Record<string, string>
      sealing ??= sealUnsealed().finally(() => {
        sealing = undefined
      })
      await sealing
      const [row] = await db.select({ value: indexers.credentialsEncrypted }).from(indexers).where(eq(indexers.id, id))
      if (!row || !sealer.isSealed(row.value)) throw new UnsealableCredentialsError(id)
      return (await sealer.open(row.value)) as Record<string, string>
    },
  }
}
