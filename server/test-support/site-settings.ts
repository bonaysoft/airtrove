import { createMemorySiteSettings } from '@server/modules/platform'
import type { CloudRegistration, SiteSettingValues } from '@shared/settings'
import type { MetadataPreferences } from '@shared/types/metadata'

export function registrationWith(
  license: Partial<NonNullable<CloudRegistration['license']>> | null,
): CloudRegistration {
  return {
    instanceId: 'ins_test',
    rules: null,
    license: license && { id: 'lic_test', edition: 'pro', status: 'active', entitlements: [], limits: {}, ...license },
    account: null,
    services: [],
    links: null,
    hostedRefusal: null,
    syncedAt: null,
  }
}

export function proSiteSettings(initial: Partial<SiteSettingValues> = {}) {
  return createMemorySiteSettings({ cloud_registration: registrationWith({ entitlements: ['pro'] }), ...initial })
}

export function hashCacheSettings(hashCache: SiteSettingValues['hash_cache'] = { isReporting: true }) {
  return {
    cloud_registration: {
      ...registrationWith(null),
      account: { id: 'acct_test', name: 'Home' },
      services: [{ key: 'hash_cache', endpoint: 'https://cloud.test/v1/hash-cache', limits: {} }],
    },
    cloud_registration_key: {
      privateJwk: { kty: 'OKP' as const, crv: 'Ed25519' as const, x: 'x', d: 'd' },
      thumbprint: 'instance-key',
    },
    hash_cache: hashCache,
  } satisfies Partial<SiteSettingValues>
}

export function metadataPreferences(patch: Partial<MetadataPreferences> = {}): MetadataPreferences {
  return {
    language: null,
    localizedArtwork: true,
    refreshInterval: 'weekly',
    lastRefreshedAt: null,
    refreshRequestedAt: null,
    ...patch,
  }
}
