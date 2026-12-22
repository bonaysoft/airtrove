import {
  SECRET_SITE_SETTING_KEYS,
  type SiteSettingKey,
  type SiteSettingValues,
  siteSettingSchemas,
} from '@shared/settings'
import type { SecretSealer, SiteSettingRow, SiteSettings, SiteSettingsRepo } from '../ports'

const SECRET_KEYS: ReadonlySet<SiteSettingKey> = new Set(SECRET_SITE_SETTING_KEYS)

export function createSiteSettings(repo: SiteSettingsRepo, sealer: SecretSealer): SiteSettings {
  const settings: SiteSettings = {
    async get(key) {
      return (await settings.getMany([key]))[key] ?? null
    },

    async getMany<K extends SiteSettingKey>(keys: readonly K[]) {
      const values: Partial<Pick<SiteSettingValues, K>> = {}
      for (const row of await repo.getMany(keys)) {
        const key = row.key as K
        values[key] = await decodeSiteSetting(key, row, sealer)
      }
      return values
    },

    async set(key, value, now) {
      await repo.put(await encodeSiteSetting(key, value, sealer), now)
    },

    async getOrInsert(key, value, now) {
      const stored = await repo.putIfAbsent(await encodeSiteSetting(key, value, sealer), now)
      return decodeSiteSetting(key, stored, sealer)
    },

    raise: (key, value, now) => repo.raise(key, siteSettingSchemas[key].parse(value), now),

    patch: (key, fields, now) => repo.patch(key, siteSettingSchemas[key].parse(fields), now),

    delete: (keys, now) => repo.delete(keys, now),
  }
  return settings
}

export async function decodeSiteSetting<K extends SiteSettingKey>(
  key: K,
  row: SiteSettingRow,
  sealer: SecretSealer,
): Promise<SiteSettingValues[K]> {
  const stored: unknown =
    row.valueEncrypted === null ? JSON.parse(row.value ?? 'null') : await sealer.open(row.valueEncrypted)
  return siteSettingSchemas[key].parse(stored)
}

async function encodeSiteSetting<K extends SiteSettingKey>(
  key: K,
  value: SiteSettingValues[K],
  sealer: SecretSealer,
): Promise<SiteSettingRow> {
  const checked = siteSettingSchemas[key].parse(value)
  return SECRET_KEYS.has(key)
    ? { key, value: null, valueEncrypted: await sealer.seal(checked) }
    : { key, value: JSON.stringify(checked), valueEncrypted: null }
}
