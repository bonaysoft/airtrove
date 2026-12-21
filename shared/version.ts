declare const __APP_VERSION__: string | undefined
declare const __APP_COMMIT__: string | null | undefined

export const APP_VERSION = typeof __APP_VERSION__ === 'string' && __APP_VERSION__ ? __APP_VERSION__ : '0.0.0'
export const APP_COMMIT = typeof __APP_COMMIT__ === 'string' && __APP_COMMIT__ ? __APP_COMMIT__ : null
export function formatBuildVersion(version: string, commit: string | null): string {
  return commit ? `${version}+${commit}` : version
}

export const UPSTREAM_REPOSITORY_URL = 'https://github.com/bonaysoft/airtrove'
export const SYNC_FORK_DOCS_URL =
  'https://docs.github.com/en/pull-requests/collaborating-with-pull-requests/working-with-forks/syncing-a-fork'
