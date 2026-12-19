import { NoArchivableFilesError } from '@server/kernel/errors'
import { getDownloadResourceDirectory, parseDownloadResourceType } from '@shared/download-metadata'
import type { StorageDirectories } from '@shared/types/storage'
import type { ArchiveWork } from '../archive'
import { folderWork } from './folder-archive'
import type { AcquisitionKind, AcquisitionKindDeps, ArchiveSubjectInput } from './kind'

export { createBookAcquisitionKind } from './book'
export type { AcquisitionKind, AcquisitionKindDeps, SearchPlan, SearchWanted, TitleCardRead } from './kind'
export { createMusicAcquisitionKind } from './music'
export { createVideoAcquisitionKind, type VideoAcquisitionKind } from './video'

export async function archiveSubject(
  kinds: readonly AcquisitionKind[],
  deps: AcquisitionKindDeps,
  subject: ArchiveSubjectInput,
  directories?: StorageDirectories | null,
): Promise<ArchiveWork> {
  for (const kind of kinds) {
    const work = await kind.archiveSubject(deps, subject, directories)
    if (work) return work
  }
  const type = parseDownloadResourceType(subject.spec.category)
  const directory = getDownloadResourceDirectory(subject.spec.category, directories) ?? 'Downloads'
  if (type === 'music' || type === 'ebook' || type === 'audiobook') {
    throw new NoArchivableFilesError()
  }
  return folderWork(`${directory}/${subject.spec.title || subject.id}`)
}
