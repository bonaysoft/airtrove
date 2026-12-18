import { ResourceConflictError, ResourceUnavailableError } from '@server/kernel/errors'
import { encryptConnectorPayload } from '@server/modules/platform'
import type { DeviceDriveKind, StorageCredentialsInput } from '@shared/types/storage'
import type { DriveDeviceClient, DriveDeviceCode, StorageDeps } from '../ports'
import { unsealTransaction } from './authorization-transaction'
import { createRotatingSession, isFresh } from './rotating-session'

interface DeviceTransaction {
  purpose: 'drive-device'
  client: DriveDeviceClient
  state: DriveDeviceCode
  expiresAt: number
}
interface Approval {
  purpose: 'drive-approval'
  client: DriveDeviceClient
  accessToken: string
  refreshToken: string
  expiresAt: number
}

function auth(deps: StorageDeps) {
  if (!deps.driveDeviceAuth) throw new ResourceUnavailableError('Drive authorization is unavailable.')
  return deps.driveDeviceAuth
}

export async function beginDriveSignIn(deps: StorageDeps, secret: string, client: DriveDeviceClient) {
  const { state, expiresIn, ...display } = await auth(deps).start(client)
  const expiresAt = Date.now() + Math.min(600, expiresIn) * 1000
  const transaction: DeviceTransaction = { purpose: 'drive-device', client, state, expiresAt }
  return { ...display, expiresAt, scan: await encryptConnectorPayload(secret, transaction) }
}

export async function checkDriveSignIn(deps: StorageDeps, secret: string, scan: string) {
  const transaction = await unsealTransaction<DeviceTransaction>(secret, scan, 'drive-device')
  if (!transaction || transaction.expiresAt <= Date.now())
    throw new ResourceConflictError('Drive authorization expired. Sign in again.')
  const { client, state } = transaction
  const tokens = await auth(deps).check(client, state)
  if (typeof tokens === 'string') return { status: tokens }
  const approval: Approval = {
    purpose: 'drive-approval',
    client,
    ...tokens,
    expiresAt: Math.min(tokens.expiresAt, Date.now() + 600_000),
  }
  return { status: 'authorized' as const, authorization: await encryptConnectorPayload(secret, approval) }
}

export async function driveApproval(secret: string, kind: DeviceDriveKind, input: StorageCredentialsInput) {
  const approval =
    input.authorization && (await unsealTransaction<Approval>(secret, input.authorization, 'drive-approval'))
  if (!approval || approval.client.kind !== kind || !isFresh(approval.expiresAt))
    throw new ResourceConflictError('Authorize this drive again before saving.')
  const { clientId, clientSecret } = approval.client
  const credentials = { clientId, clientSecret, refreshToken: approval.refreshToken, driveSession: input.driveSession }
  return { credentials, draft: deviceCredentials(approval.accessToken, input.driveSession) }
}

export function deviceCredentials(accessToken: string, cookie?: string): StorageCredentialsInput {
  return { driveSession: JSON.stringify({ accessToken, ...(cookie ? { cookie } : {}) }) }
}

export function driveSession(
  deps: StorageDeps,
  secret: string,
  id: string,
  kind: DeviceDriveKind,
  credentials: StorageCredentialsInput,
) {
  return createRotatingSession(deps, secret, id, credentials, {
    provider: kind,
    unauthorized: (message) => new ResourceConflictError(message),
    async rotate({ clientId, clientSecret, refreshToken }) {
      if (!clientId || !refreshToken) throw new ResourceConflictError('Sign in to the drive again.')
      return auth(deps).refresh({ kind, clientId, clientSecret }, refreshToken)
    },
  })
}
