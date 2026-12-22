import { describe, expect, it } from 'vitest'
import { sameStoredObject } from './same-stored-object'

describe('same stored object', () => {
  it('A16 matches keys in one bucket, nested Google Drive roots, and stops at path boundaries', () => {
    expect(
      sameStoredObject(
        { kind: 's3', bucket: 'media', key: 'library/Movies/Film.mkv' },
        { kind: 's3', bucket: 'media', key: 'library/Movies/Film.mkv' },
      ),
    ).toBe(true)
    expect(
      sameStoredObject(
        { kind: 's3', bucket: 'media', key: '/library/Movies/Film.mkv' },
        { kind: 's3', bucket: 'media', key: 'library/Movies/Film.mkv' },
      ),
    ).toBe(true)
    expect(
      sameStoredObject(
        { kind: 's3', bucket: 'media', key: 'library/Movies/Film.mkv' },
        { kind: 's3', bucket: 'media', key: 'library/Movies/Other.mkv' },
      ),
    ).toBe(false)
    expect(
      sameStoredObject(
        { kind: 'google_drive', bucket: 'root-a', key: 'Movies/Film.mkv' },
        { kind: 'google_drive', bucket: 'root-b', key: 'Sub/Movies/Film.mkv' },
      ),
    ).toBe(true)
    expect(
      sameStoredObject(
        { kind: 'google_drive', bucket: 'root-a', key: 'Sub/Movies/Film.mkv' },
        { kind: 'google_drive', bucket: 'root-b', key: 'Movies/Film.mkv' },
      ),
    ).toBe(true)
    expect(
      sameStoredObject(
        { kind: 'google_drive', bucket: 'root-a', key: 'Movies/Film.mkv' },
        { kind: 'google_drive', bucket: 'root-b', key: 'Movies/Film.mkv' },
      ),
    ).toBe(false)
    expect(
      sameStoredObject(
        { kind: 's3', bucket: 'media', key: 'library/Movies/Film.mkv' },
        { kind: 's3', bucket: 'other', key: 'Sub/library/Movies/Film.mkv' },
      ),
    ).toBe(false)
    expect(
      sameStoredObject(
        { kind: 's3', bucket: 'media', key: 'ab/x.mkv' },
        { kind: 's3', bucket: 'media', key: 'cab/x.mkv' },
      ),
    ).toBe(false)
    expect(
      sameStoredObject(
        { kind: 'google_drive', bucket: 'root-a', key: 'ab/x.mkv' },
        { kind: 'google_drive', bucket: 'root-b', key: 'cab/x.mkv' },
      ),
    ).toBe(false)
    expect(
      sameStoredObject(
        { kind: 'google_drive', bucket: 'root-a', key: 'cab/x.mkv' },
        { kind: 'google_drive', bucket: 'root-b', key: 'ab/x.mkv' },
      ),
    ).toBe(false)
  })
  it('case 8 compares Google Drive objects by the folder in the key and the path without its marker', () => {
    expect(
      sameStoredObject(
        { kind: 'google_drive', bucket: 'first', key: 'folder-id:A/Movies/Film.mkv' },
        { kind: 'google_drive', bucket: 'second', key: 'folder-id:A/Movies/Film.mkv' },
      ),
    ).toBe(true)
    expect(
      sameStoredObject(
        { kind: 'google_drive', bucket: 'same', key: 'folder-id:A/Movies/Film.mkv' },
        { kind: 'google_drive', bucket: 'same', key: 'folder-id:B/Movies/Film.mkv' },
      ),
    ).toBe(false)
    expect(
      sameStoredObject(
        { kind: 'google_drive', bucket: 'first', key: 'folder-id:A/Movies/Film.mkv' },
        { kind: 'google_drive', bucket: 'second', key: 'folder-id:B/Film.mkv' },
      ),
    ).toBe(true)
    expect(
      sameStoredObject(
        { kind: 'google_drive', bucket: 'elsewhere', key: 'folder-id:A/Movies/Film.mkv' },
        { kind: 'google_drive', bucket: 'A', key: 'Movies/Film.mkv' },
      ),
    ).toBe(true)
  })
})
