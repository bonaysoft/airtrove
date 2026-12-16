import { describe, expect, it } from 'vitest'
import { listConnectorProviders } from './connector-auth'
import type { Deps } from './deps'

describe('listConnectorProviders', () => {
  it('offers each music profile source by profile, and Trakt by device sign-in when it is configured', () => {
    const deps = { musicProfileSources: new Map([['netease', {}]]), trakt: {} } as never as Deps

    expect(listConnectorProviders(deps)).toEqual([
      { kind: 'netease', authModes: ['profile'], capabilities: ['music.playlists.read'] },
      { kind: 'trakt', authModes: ['device'], capabilities: ['library.import'] },
    ])
    expect(listConnectorProviders({ ...deps, trakt: undefined } as Deps).map((provider) => provider.kind)).toEqual([
      'netease',
    ])
  })
})
