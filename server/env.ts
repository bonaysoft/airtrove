import type { StorageRouting } from '@shared/types/storage'

type OptionalVars = 'PUBLIC_APP_ORIGIN' | 'CRYPTO_SECRET' | 'EMAIL' | 'MUSIC_INDEX_URL' | 'MUSIC_INDEX_KEY'

export type RawEnv = Omit<Cloudflare.Env, OptionalVars> & {
  PUBLIC_APP_ORIGIN?: string
  CRYPTO_SECRET?: string
  MUSIC_INDEX_URL?: string
  MUSIC_INDEX_KEY?: string
  AIRMETA_ORIGIN?: string
  AIRMETA_LISTING_CACHE?: string
  CLOUD_ORIGIN?: string
  LICENSE_RULES_KEY?: string
  RELEASES_API_URL?: string
  APP_VERSION?: string
  EMAIL?: SendEmail
}

export interface RuntimeSettings {
  mailFrom: string | null
  trakt: { clientId: string; clientSecret: string } | null
  musicAutoTagging: boolean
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
