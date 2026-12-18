import type { StorageRouting } from '@shared/types/storage'

type OptionalVars = 'PUBLIC_APP_ORIGIN' | 'CRYPTO_SECRET' | 'EMAIL' | 'STREAM_BUFFER'

export type RawEnv = Omit<Cloudflare.Env, OptionalVars> & {
  PUBLIC_APP_ORIGIN?: string
  CRYPTO_SECRET?: string
  AIRMETA_ORIGIN?: string
  AIRMETA_LISTING_CACHE?: string
  CLOUD_ORIGIN?: string
  LICENSE_RULES_KEY?: string
  RELEASES_API_URL?: string
  APP_VERSION?: string
  EMAIL?: SendEmail
  STREAM_BUFFER?: R2Bucket
}

export interface RuntimeSettings {
  mailFrom: string | null
  trakt: { clientId: string; clientSecret: string } | null
  stremioLiveStreamLimit: number
  downloaderOrder: string[]
  storageRouting: StorageRouting
  pauseLimitMinutes: number
}

export type Env = RawEnv & {
  authSecret: string
  connectorCredentialsSecret: string
  downloadResourceRefSecret: string
  siteOriginSource?: 'environment' | 'setting' | 'request'
  settings: RuntimeSettings
}
