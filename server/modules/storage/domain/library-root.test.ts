import { describe, expect, it } from 'vitest'
import { displayPath, libraryRoot, splitLibraryKey } from './library-root'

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
})
