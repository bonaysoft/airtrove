import { folderFilePath } from '@server/modules/library'
import { type ArchiveWork, extensionOf, sharedRoot } from '../archive'

export function folderWork(folder: string): ArchiveWork & { folder: string } {
  return {
    kind: 'files',
    folder,
    accept: ['video', 'audio', 'book'],
    duplicates: 'keep-first',
    identify(files, directories) {
      const shelves = [directories.music, directories.ebook, directories.audiobook].map(
        (dir) => `${dir.toLowerCase()}/`,
      )
      const root = sharedRoot(files.map((file) => file.path))
      return [...files]
        .sort((a, b) => a.path.localeCompare(b.path))
        .map((file) => {
          const path = folderFilePath(folder, file.path.slice(root.length), extensionOf(file.path))
          const position = path.toLowerCase()
          if (shelves.some((shelf) => position.startsWith(shelf))) return { file, reason: 'outside-folder' }
          return { file, path, position }
        })
    },
  }
}
