import { describe, expect, it } from 'vitest'
import { formatBuildVersion } from './version'

describe('formatBuildVersion', () => {
  it('reports the version with the commit as semver build metadata', () => {
    expect(formatBuildVersion('1.1.0', '76f89f7')).toBe('1.1.0+76f89f7')
  })

  it('reports the bare version when no commit is known', () => {
    expect(formatBuildVersion('1.1.0', null)).toBe('1.1.0')
  })
})
