import type { ConnectorSummary, MusicProfileConnectorInput, MusicProfileSummary } from '@shared/types/subscriptions'
import type { MusicProfileSource } from '../ports'
import { enqueueConnectorSync, toConnectorSummary } from './connectors'
import type { Deps } from './deps'

export class MusicProfilesUnsupportedError extends Error {}
export class MusicProfileNotFoundError extends Error {}

export async function findMusicProfiles(deps: Deps, platform: string, query: string): Promise<MusicProfileSummary[]> {
  return (await profileSource(deps, platform).findProfile(query)).map((profile) => ({
    platform,
    profileId: profile.externalAccountId,
    displayName: profile.displayName,
    avatarUrl: profile.avatarUrl,
  }))
}

export async function linkMusicProfile(
  deps: Deps,
  userId: string,
  input: MusicProfileConnectorInput,
): Promise<ConnectorSummary> {
  const platform = input.kind
  const profile = (await profileSource(deps, platform).findProfile(input.profileId)).find(
    (item) => item.externalAccountId === input.profileId,
  )
  if (!profile) throw new MusicProfileNotFoundError(`${platform} has no profile ${input.profileId}.`)
  const current = await deps.connectorsRepo.findByKind(userId, platform)
  const record = await deps.connectorsRepo.save(userId, platform, {
    externalAccountId: profile.externalAccountId,
    displayName: profile.displayName,
    avatarUrl: profile.avatarUrl,
    settings: current?.externalAccountId === profile.externalAccountId ? current.settings : {},
    credentialsEncrypted: null,
    status: 'connected',
    enabled: current?.enabled ?? true,
  })
  await enqueueConnectorSync(deps, userId, record.id, `music-profile-link:${crypto.randomUUID()}`)
  return toConnectorSummary(deps, record)
}

function profileSource(deps: Deps, platform: string): MusicProfileSource {
  const source = deps.musicProfileSources.get(platform)
  if (!source) throw new MusicProfilesUnsupportedError(`${platform} has no public profiles to link.`)
  return source
}
