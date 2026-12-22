import { ResourceConflictError } from '@server/kernel/errors'
import {
  METADATA_ADDON_IDS,
  type MetadataAddon,
  type MetadataAddonId,
  type MetadataAddonPatch,
} from '@shared/types/metadata'
import { type BangumiMatchQuery, matchesBangumiSubject } from '../domain/bangumi-match'
import type { AddonTarget, BangumiSubject, BangumiTarget, Metadata } from '../ports'
import {
  ADDON_NAMES,
  type AddonDeps,
  addonRecords,
  enabledAddons,
  isOn,
  isSwitchable,
  needsOwnKey,
  servedByAirMeta,
  toAddon,
} from './addon-state'

type AddonSettingsDeps = Pick<Metadata, 'metadataSettingsRepo' | 'metadataCloud'>

export async function listMetadataAddons(deps: AddonSettingsDeps): Promise<MetadataAddon[]> {
  const [records, served] = await Promise.all([addonRecords(deps), servedByAirMeta(deps)])
  return METADATA_ADDON_IDS.map((id) => toAddon(id, records.get(id), served.has(id)))
}

export async function updateMetadataAddon(
  deps: AddonSettingsDeps,
  id: MetadataAddonId,
  patch: MetadataAddonPatch,
): Promise<MetadataAddon> {
  if (id === 'airmeta') throw new ResourceConflictError('AirMeta has no settings and is always on when available.')
  const [records, served] = await Promise.all([addonRecords(deps), servedByAirMeta(deps)])
  const current = records.get(id)
  const apiKey = patch.apiKey === undefined ? (current?.apiKey ?? null) : patch.apiKey.trim() || null
  const next = { id, apiKey, enabled: current?.enabled ?? false, updatedAt: null }
  const enabled = patch.enabled ?? isOn(id, isSwitchable(id) ? current : next, served.has(id))
  if (!isSwitchable(id) && patch.enabled === false) {
    throw new ResourceConflictError(`${ADDON_NAMES[id]} is always on when available.`)
  }
  if (enabled && !toAddon(id, next, served.has(id)).available) {
    throw new ResourceConflictError(
      id === 'fanart'
        ? 'AirMeta does not serve fanart.tv and no instance key is set.'
        : `${ADDON_NAMES[id]} is read only through AirMeta, which does not serve it now.`,
    )
  }
  if (enabled && needsOwnKey(id, served.has(id)) && !apiKey) {
    throw new ResourceConflictError(`${ADDON_NAMES[id]} needs an API key before it can be turned on.`)
  }
  return toAddon(id, await deps.metadataSettingsRepo.saveAddon(id, { enabled, apiKey }), served.has(id))
}

export async function fanartTarget(deps: AddonDeps): Promise<AddonTarget | null> {
  return (await enabledAddons(deps)).targets.fanart ?? null
}

export async function findBangumiSubject(
  deps: Pick<Metadata, 'metadataAddons'>,
  target: BangumiTarget,
  query: BangumiMatchQuery,
): Promise<BangumiSubject | null> {
  const subject =
    query.releaseYear == null
      ? await deps.metadataAddons.bangumiSearch(target, query.originalTitle)
      : await deps.metadataAddons.bangumiSearch(target, query.originalTitle, query.releaseYear)
  return subject && matchesBangumiSubject(subject, query) ? subject : null
}
