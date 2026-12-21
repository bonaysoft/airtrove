import type { RouteEnv } from '@server/kernel/http'
import type { Platform } from '../ports'
import type { EditionDeps } from '../usecases/editions'
import type { LicenseDeps } from '../usecases/license'

export type PlatformRouteDeps = Platform & LicenseDeps & EditionDeps

export type PlatformEnv = RouteEnv<PlatformRouteDeps, { sessionId: string }>
