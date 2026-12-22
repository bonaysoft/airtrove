import type { IndexersRepo } from '../ports'

export async function sealStoredCredentials(deps: {
  indexersRepo: Pick<IndexersRepo, 'sealUnsealedCredentials'>
}): Promise<{ indexers: number }> {
  return { indexers: await deps.indexersRepo.sealUnsealedCredentials() }
}
