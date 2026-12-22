import { encryptConnectorPayload } from '@server/modules/platform'
import type { DigestRequest, StorageConfig, StorageGateway, StorageSession } from '../ports'
import { unsealTransaction } from './authorization-transaction'
import { isFresh } from './rotating-session'

const TICKET_VALIDITY_MS = 60 * 60 * 1000

interface UploadTicket {
  purpose: 'storage-upload-ticket'
  storageId: string
  accessToken: string
  expiresAt: number
}

export type RapidUploadChallenge =
  | { seed: string; ticket: string; algorithms?: never }
  | (Omit<DigestRequest, 'confirmOnly'> & { seed?: never; ticket?: never })

// [spec: storages/aliyundrive-rapid-upload]
export async function openRapidUploadChallenge(
  secret: string,
  storageId: string,
  config: StorageConfig,
  gateway: StorageGateway,
): Promise<RapidUploadChallenge | null> {
  if (gateway.digests) {
    const { confirmOnly: _, ...challenge } = gateway.digests
    return challenge
  }
  if (!gateway.rapidUploadSeed || !config.session?.lease) return null
  const { accessToken, expiresAt } = await config.session.lease(TICKET_VALIDITY_MS)
  const ticket: UploadTicket = { purpose: 'storage-upload-ticket', storageId, accessToken, expiresAt }
  return { seed: gateway.rapidUploadSeed(accessToken), ticket: await encryptConnectorPayload(secret, ticket) }
}

export async function redeemRapidUploadTicket(
  secret: string,
  storageId: string,
  config: StorageConfig,
  gateway: StorageGateway,
  ticket: string,
): Promise<{ config: StorageConfig; seed: string } | null> {
  const sealed = await unsealTransaction<UploadTicket>(secret, ticket, 'storage-upload-ticket')
  const fallback = config.session
  if (!sealed || sealed.storageId !== storageId || !isFresh(sealed.expiresAt) || !fallback) return null
  if (!gateway.rapidUploadSeed) return null
  let invalidated = false
  const session: StorageSession = {
    async accessToken() {
      return invalidated ? fallback.accessToken() : sealed.accessToken
    },
    invalidate() {
      if (invalidated) fallback.invalidate()
      invalidated = true
    },
  }
  return { config: { ...config, session }, seed: gateway.rapidUploadSeed(sealed.accessToken) }
}
