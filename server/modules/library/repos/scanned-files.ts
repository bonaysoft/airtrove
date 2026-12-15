import { classifyFile } from '@tftt/airfin-core'
import { isAudiobookFile, isEbookFile, scannedBookFormat } from '../domain/book-file'
import { isAudioFile } from '../domain/music-file'
import type { ScannedFiles } from '../ports'
import { readAlbumPath, readBookPath, readVideoPath } from '../usecases/storage-layout'

export const scannedFiles: ScannedFiles = {
  classify(path, root = '', directories = null) {
    const kind = classifyFile(path)
    if (kind === 'subtitle') return 'subtitle'
    if (kind === 'video') {
      return readVideoPath(path, root, directories, 'tvshows').episodeNumber === null ? 'movies' : 'tvshows'
    }
    if (isEbookFile(path) || isAudiobookFile(path, root, directories)) return 'books'
    if (isAudioFile(path, null)) return 'music'
    return 'other'
  },
  read(collectionType, path, root, directories = null) {
    if (collectionType === 'music') {
      return isAudioFile(path, null) ? readAlbumPath(path, root, directories) : null
    }
    if (collectionType === 'books') {
      return scannedBookFormat(path) ? readBookPath(path, root, directories) : null
    }
    if (classifyFile(path) !== 'video') return null
    return readVideoPath(path, root, directories, collectionType)
  },
}
