import type { RouteEnv } from '@server/kernel/http'
import type { AuthenticatedUser } from '@server/modules/identity'
import type { ShelfDeps } from '../usecases/deps'

export type ShelfEnv = RouteEnv<ShelfDeps, { user: AuthenticatedUser }>
export type PublicShelfEnv = RouteEnv<ShelfDeps>
