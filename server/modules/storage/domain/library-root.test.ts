import { describe, expect, it } from 'vitest'
import { displayPath, libraryRoot, pathInStorage, splitLibraryKey } from './library-root'

describe('library root and key', () => {
  it('case 7 names a Google Drive root by its folder id and other roots by their trimmed prefix', () => {
    expect(libraryRoot({ kind: 'google_drive', bucket: 'A', prefix: null })).toBe('folder-id:A')
    expect(libraryRoot({ kind: 'google_drive', bucket: '', prefix: null })).toBe('folder-id:root')
    expect(libraryRoot({ kind: 'google_drive', bucket: 'root', prefix: null })).toBe('folder-id:root')
    expect(libraryRoot({ kind: 'google_drive', bucket: 'A', prefix: '/Media/' })).toBe('folder-id:A/Media')
    expect(libraryRoot({ kind: 's3', bucket: 'media', prefix: '/library/' })).toBe('library')
    expect(libraryRoot({ kind: 's3', bucket: 'media', prefix: null })).toBe('')
  })

  it('case 7 splits a marked key and shows its path without the marker', () => {
    expect(splitLibraryKey('folder-id:A/Movies/Film.mkv')).toEqual({
      folderId: 'A',
      path: 'Movies/Film.mkv',
    })
    expect(splitLibraryKey('folder-id:A')).toEqual({ folderId: 'A', path: '' })
    expect(splitLibraryKey('Movies/Film.mkv')).toEqual({ folderId: null, path: 'Movies/Film.mkv' })
    expect(splitLibraryKey('folder-id:/x')).toEqual({ folderId: null, path: 'folder-id:/x' })

    expect(displayPath('folder-id:A/Movies/Film.mkv')).toBe('Movies/Film.mkv')
    expect(displayPath('folder-id:A')).toBe('')
    expect(displayPath('Movies/Film.mkv')).toBe('Movies/Film.mkv')
    expect(displayPath('folder-id:/x')).toBe('folder-id:/x')
  })

  it('shows a key under the name of its storage', () => {
    const s3 = { name: 'NAS/Main', kind: 's3' as const, bucket: 'media', options: {} }
    expect(pathInStorage(s3, 'Airtrove/Movies/Film.mkv')).toBe('/NAS-Main/Airtrove/Movies/Film.mkv')
    expect(pathInStorage(s3, '/Movies/Film.mkv')).toBe('/NAS-Main/Movies/Film.mkv')
  })

  it('names the chosen Google Drive folder, but not for a file kept in an earlier one', () => {
    const drive = {
      name: 'Drive',
      kind: 'google_drive' as const,
      bucket: 'A',
      options: { folderPath: 'Media / Airtrove' },
    }
    expect(pathInStorage(drive, 'folder-id:A/Movies/Film.mkv')).toBe('/Drive/Media/Airtrove/Movies/Film.mkv')
    expect(pathInStorage(drive, 'Movies/Film.mkv')).toBe('/Drive/Media/Airtrove/Movies/Film.mkv')
    expect(pathInStorage(drive, 'folder-id:B/Movies/Film.mkv')).toBe('/Drive/Movies/Film.mkv')
    expect(pathInStorage({ ...drive, bucket: '', options: {} }, 'folder-id:root/Movies/Film.mkv')).toBe(
      '/Drive/Movies/Film.mkv',
    )
  })
})
