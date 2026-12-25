import type { InstanceVersion, LatestRelease } from '@shared/types/platform'
import { UPSTREAM_REPOSITORY_URL } from '@shared/version'
import { isNewerVersion, normalizeVersion } from '../domain/version'
import type { ReleaseCatalog, UpstreamBase } from '../ports'

export interface VersionDeps {
  releases?: ReleaseCatalog
}

function isMissingRelease(release: LatestRelease, base: UpstreamBase): boolean {
  if (base === 'unavailable') return false
  if (base === 'unknown' || !release.publishedAt) return true
  return Date.parse(base.committedAt) < Date.parse(release.publishedAt)
}

export async function getInstanceVersion(
  deps: VersionDeps,
  currentRaw: string,
  commit: string | null,
): Promise<InstanceVersion> {
  const current = normalizeVersion(currentRaw)
  const latest = deps.releases ? await deps.releases.latest() : null
  const updateAvailable = Boolean(
    deps.releases &&
      latest &&
      isNewerVersion(current, latest.version) &&
      isMissingRelease(latest, commit ? await deps.releases.upstreamBase(commit) : 'unknown'),
  )
  return {
    current,
    commit,
    updateAvailable,
    latest,
    repositoryUrl: UPSTREAM_REPOSITORY_URL,
  }
}
