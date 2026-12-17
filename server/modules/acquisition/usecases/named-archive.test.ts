import { NoArchivableFilesError } from '@server/kernel/errors'
import { audiobookGroupKey, parseAudioPath, readAlbumGuess, readBookGuess } from '@tftt/airfin-core'
import { describe, expect, it } from 'vitest'
import { planArchive } from './archive'
import { type Album, albumWork } from './kinds/album-archive'
import { type Book, bookWork } from './kinds/book-archive'

type ArchiveSubject = ({ kind: 'album' } & Album) | ({ kind: 'book' } & Book)

function planDownloadArchive(
  files: Parameters<typeof planArchive>[0],
  subject: ArchiveSubject,
  directories: typeof dirs,
) {
  return planArchive(files, subject.kind === 'album' ? albumWork(subject) : bookWork(subject), directories).placements
}

const dirs = { music: 'Library/Records', ebook: 'Library/Books', audiobook: 'Library/Spoken' }
const book = {
  kind: 'book',
  format: 'audiobook',
  author: 'Jane Austen',
  title: 'Pride and Prejudice',
  year: 1813,
  titles: ['Pride and Prejudice', '傲慢与偏见'],
  creators: ['Jane Austen', '简·奥斯汀'],
  releaseTitle: 'Jane Austen - Pride and Prejudice',
} satisfies ArchiveSubject
const track = { title: 'Airbag', discNumber: 1, trackNumber: 1, durationMs: null, songKey: null }
const album = {
  kind: 'album',
  title: 'OK Computer',
  artist: 'Radiohead',
  year: 1997,
  titles: ['OK Computer'],
  creators: ['Radiohead'],
  releaseTitle: 'Radiohead - OK Computer (1997) [FLAC 16bit-44.1kHz]',
  tracks: [track],
  songKey: null,
} satisfies ArchiveSubject

function paths(subject: ArchiveSubject, ...sources: string[]) {
  const files = sources.map((path, fileIdx) => ({ path, fileIdx, sizeBytes: 123 }))
  return planDownloadArchive(files, subject, dirs).map((file) => file.path)
}

describe('music and book archive paths', () => {
  it('round trips a track through both album and track parsers, keeping only a unique disc and title match', () => {
    const twoDiscs = { ...album, tracks: [track, { ...track, discNumber: 2 }] }
    const archived = paths(twoDiscs, '01 - Airbag.flac', 'Radiohead/OK Computer/CD2/01 - Radiohead - Airbag.FLAC')
    expect(archived).toEqual(['Library/Records/Radiohead/OK Computer (1997)/CD 2/01 - Airbag.flac'])
    expect(readAlbumGuess(archived[0]!, '', dirs)).toMatchObject({
      title: 'OK Computer',
      creator: 'Radiohead',
      year: 1997,
    })
    expect(parseAudioPath(archived[0]!)).toMatchObject({ title: 'Airbag', discNumber: 2, trackNumber: 1 })
    expect(paths(album, '01 - Airbag.flac')).toEqual(['Library/Records/Radiohead/OK Computer (1997)/01 - Airbag.flac'])
  })

  it('files the standard tracks of a deluxe multi-disc release and leaves bonus tracks and non-audio files out [spec: music/get/filing/album-edition-filed]', () => {
    const okComputerTracks = [
      'Airbag',
      'Paranoid Android',
      'Subterranean Homesick Alien',
      'Exit Music (for a Film)',
      'Let Down',
      'Karma Police',
      'Fitter Happier',
      'Electioneering',
      'Climbing Up the Walls',
      'No Surprises',
      'Lucky',
      'The Tourist',
    ].map((title, index) => ({
      title,
      discNumber: 1,
      trackNumber: index + 1,
      durationMs: null,
      songKey: null,
    }))
    const deluxeRoot = 'Radiohead - OK Computer (1997,2009 Deluxe) [FLAC] 88'
    const deluxeAlbum: ArchiveSubject = {
      ...album,
      titles: ['OK Computer', 'OK Computer: OKNOTOK 1997 2017', '...'],
      creators: ['Radiohead', '电台司令'],
      releaseTitle: deluxeRoot,
      tracks: okComputerTracks,
    }
    const deluxeFiles = [
      `${deluxeRoot}/CD 1/01. Airbag.flac`,
      `${deluxeRoot}/CD 1/02. Paranoid Android.flac`,
      `${deluxeRoot}/CD 1/03. Subterranean Homesick Alien.flac`,
      `${deluxeRoot}/CD 1/04. Exit Music (For A Film).flac`,
      `${deluxeRoot}/CD 1/05. Let Down.flac`,
      `${deluxeRoot}/CD 1/06. Karma Police.flac`,
      `${deluxeRoot}/CD 1/07. Fitter Happier.flac`,
      `${deluxeRoot}/CD 1/08. Electioneering.flac`,
      `${deluxeRoot}/CD 1/09. Climbing Up The Walls.flac`,
      `${deluxeRoot}/CD 1/10. No Surprises.flac`,
      `${deluxeRoot}/CD 1/11. Lucky.flac`,
      `${deluxeRoot}/CD 1/12. The Tourist.flac`,
      `${deluxeRoot}/CD 1/auCDtect.txt`,
      `${deluxeRoot}/CD 1/DR7.txt`,
      `${deluxeRoot}/CD 1/folder.jpg`,
      `${deluxeRoot}/CD 1/Radiohead - OK Computer (1) (Capitol 50999 6 93623 2 3).log`,
      `${deluxeRoot}/CD 1/Radiohead - OK Computer (1).accurip`,
      `${deluxeRoot}/CD 1/Radiohead - OK Computer (1).cue`,
      `${deluxeRoot}/CD 1/Radiohead - OK Computer (1).m3u`,
      `${deluxeRoot}/CD 2/01. Polyethylene (Parts 1 & 2).flac`,
      `${deluxeRoot}/CD 2/02. Pearly_.flac`,
      `${deluxeRoot}/CD 2/03. A Reminder.flac`,
      `${deluxeRoot}/CD 2/04. Melatonin.flac`,
      `${deluxeRoot}/CD 2/05. Meeting In The Aisle.flac`,
      `${deluxeRoot}/CD 2/06. Lull.flac`,
      `${deluxeRoot}/CD 2/07. Climbing Up The Walls (Zero 7 Mix).flac`,
      `${deluxeRoot}/CD 2/08. Climbing Up The Walls (Fila Brazillia Mix).flac`,
      `${deluxeRoot}/CD 2/09. Palo Alto.flac`,
      `${deluxeRoot}/CD 2/10. How I Made My Millions.flac`,
      `${deluxeRoot}/CD 2/11. Airbag (Live In Berlin).flac`,
      `${deluxeRoot}/CD 2/12. Lucky (Live In Florence).flac`,
      `${deluxeRoot}/CD 2/13. Climbing Up The Walls (BBC Radio One Evening Session_05.28.97).flac`,
      `${deluxeRoot}/CD 2/14. Exit Music (For A Film) (BBC Radio One Evening Session_05.28.97).flac`,
      `${deluxeRoot}/CD 2/15. No Surprises (BBC Radio One Evening Session_05.28.97).flac`,
      `${deluxeRoot}/CD 2/auCDtect.txt`,
      `${deluxeRoot}/CD 2/DR10.txt`,
      `${deluxeRoot}/CD 2/folder.jpg`,
      `${deluxeRoot}/CD 2/Radiohead - OK Computer (2) (Capitol 50999 6 93623 2 3).log`,
      `${deluxeRoot}/CD 2/Radiohead - OK Computer (2).accurip`,
      `${deluxeRoot}/CD 2/Radiohead - OK Computer (2).cue`,
      `${deluxeRoot}/CD 2/Radiohead - OK Computer (2).m3u`,
      `${deluxeRoot}/Jolly Roger.png`,
    ]
    const expectedPaths = [
      'Library/Records/Radiohead/OK Computer (1997)/01 - Airbag.flac',
      'Library/Records/Radiohead/OK Computer (1997)/02 - Paranoid Android.flac',
      'Library/Records/Radiohead/OK Computer (1997)/03 - Subterranean Homesick Alien.flac',
      'Library/Records/Radiohead/OK Computer (1997)/04 - Exit Music (for a Film).flac',
      'Library/Records/Radiohead/OK Computer (1997)/05 - Let Down.flac',
      'Library/Records/Radiohead/OK Computer (1997)/06 - Karma Police.flac',
      'Library/Records/Radiohead/OK Computer (1997)/07 - Fitter Happier.flac',
      'Library/Records/Radiohead/OK Computer (1997)/08 - Electioneering.flac',
      'Library/Records/Radiohead/OK Computer (1997)/09 - Climbing Up the Walls.flac',
      'Library/Records/Radiohead/OK Computer (1997)/10 - No Surprises.flac',
      'Library/Records/Radiohead/OK Computer (1997)/11 - Lucky.flac',
      'Library/Records/Radiohead/OK Computer (1997)/12 - The Tourist.flac',
    ]
    expect(paths(deluxeAlbum, ...deluxeFiles)).toEqual(expectedPaths)

    const vinylRoot = 'Radiohead - OK Computer (1997) [24 bit FLAC] [vinyl]'
    const vinylAlbum: ArchiveSubject = {
      ...deluxeAlbum,
      releaseTitle: 'Radiohead - Ok Computer (1997) [24 bit FLAC] [vinyl]',
    }
    const vinylFiles = [
      `${vinylRoot}/Radiohead - 10 - No Surprises.flac`,
      `${vinylRoot}/Radiohead - 09 - Climbing Up The Walls.flac`,
      `${vinylRoot}/Radiohead - 11 - Lucky.flac`,
      `${vinylRoot}/Radiohead - 12 - The Tourist.flac`,
      `${vinylRoot}/cover.jpg`,
      `${vinylRoot}/Radiohead - 08 - Electioneering.flac`,
      `${vinylRoot}/Radiohead - 07 - Fitter Happier.flac`,
      `${vinylRoot}/Radiohead - 03 - Subterranean Homesick Alien.flac`,
      `${vinylRoot}/Radiohead - 02 - Paranoid Android.flac`,
      `${vinylRoot}/Radiohead - 04 - Exit Music (For A Film).flac`,
      `${vinylRoot}/Radiohead - 05 - Let Down.flac`,
      `${vinylRoot}/Radiohead - 06 - Karma Police.flac`,
      `${vinylRoot}/Radiohead - 01 - Airbag.flac`,
    ]
    expect(paths(vinylAlbum, ...vinylFiles)).toEqual(expectedPaths)

    expect(
      paths(
        deluxeAlbum,
        `${deluxeRoot}/CD 1 - OK Computer/01. Airbag.flac`,
        `${deluxeRoot}/CD 2 - B-Sides/01. Airbag.flac`,
      ),
    ).toEqual(['Library/Records/Radiohead/OK Computer (1997)/01 - Airbag.flac'])
    expect(paths(deluxeAlbum, `${deluxeRoot}/CD 01/01. Airbag.flac`)).toEqual([
      'Library/Records/Radiohead/OK Computer (1997)/01 - Airbag.flac',
    ])
    expect(
      paths({ ...deluxeAlbum, releaseTitle: 'Unknown' }, 'Radiohead - OK Computer (CD 1)/01. Airbag.flac'),
    ).toEqual(['Library/Records/Radiohead/OK Computer (1997)/01 - Airbag.flac'])
    expect(paths(deluxeAlbum, 'Radiohead/1997 - OK Computer (Deluxe)/CD 1/01. Airbag.flac')).toEqual([
      'Library/Records/Radiohead/OK Computer (1997)/01 - Airbag.flac',
    ])
    expect(paths(deluxeAlbum, 'Radiohead/OK Computer/OK Computer/01. Airbag.flac')).toEqual([
      'Library/Records/Radiohead/OK Computer (1997)/01 - Airbag.flac',
    ])
    expect(paths(deluxeAlbum, 'OK Computer (1997,2009 Deluxe)/01. Airbag.flac')).toEqual([
      'Library/Records/Radiohead/OK Computer (1997)/01 - Airbag.flac',
    ])
    expect(paths(deluxeAlbum, '1997 - OK Computer/01. Airbag.flac')).toEqual([
      'Library/Records/Radiohead/OK Computer (1997)/01 - Airbag.flac',
    ])
    expect(paths(deluxeAlbum, '电台司令合集/OK Computer/01. Airbag.flac')).toEqual([
      'Library/Records/Radiohead/OK Computer (1997)/01 - Airbag.flac',
    ])
    for (const bad of [
      `${deluxeRoot}/CD 2/01. Polyethylene (Parts 1 & 2).flac`,
      `${deluxeRoot}/CD 2/11. Airbag (Live In Berlin).flac`,
      'Other Artist - OK Computer (1997) [FLAC]/01. Airbag.flac',
      'OK 1997 Computer (OK Computer)/01. Airbag.flac',
      '997 - OK Computer/01. Airbag.flac',
      'Radiohead/Kid A (2000) [FLAC]/01. Airbag.flac',
      'Radiohead/Kid A/OK Computer/01. Airbag.flac',
      'OK Computer/OK Computer/01. Airbag.flac',
    ]) {
      expect(paths(deluxeAlbum, bad)).toEqual([])
    }
    expect(paths({ ...deluxeAlbum, releaseTitle: 'Radiohead - The Bends' }, '01. Airbag.flac')).toEqual([])
    expect(paths({ ...deluxeAlbum, releaseTitle: 'Other Artist - OK Computer' }, '01. Airbag.flac')).toEqual([])
    expect(paths({ ...deluxeAlbum, releaseTitle: 'Radiohead - The Bends' }, 'OK Computer/01. Airbag.flac')).toEqual([])
    expect(
      paths({ ...deluxeAlbum, releaseTitle: 'Other Artist - OK Computer' }, 'OK Computer/01. Airbag.flac'),
    ).toEqual([])
    expect(paths({ ...album, titles: ['...'], creators: ['...'], releaseTitle: '...' }, '01. Airbag.flac')).toEqual([])
    expect(
      paths(
        { ...album, title: 'OK', titles: ['OK'], releaseTitle: 'Radiohead - Book (1997) [FLAC]' },
        'Radiohead - Book (1997) [FLAC]/01. Airbag.flac',
      ),
    ).toEqual([])
  })

  it('reads the release folder through format folders and roman-numeral disc folders [spec: music/get/filing/album-format-disc-folders]', () => {
    const root = 'Radiohead OK Computer OKNOTOK 1997 2017 2CD 320'
    const okComputer: ArchiveSubject = {
      ...album,
      titles: ['OK Computer', 'OK Computer: OKNOTOK 1997 2017'],
      releaseTitle: root,
      tracks: [track, { ...track, title: 'Paranoid Android', trackNumber: 2 }],
    }
    const filed = (ext: string) => [`Library/Records/Radiohead/OK Computer (1997)/01 - Airbag.${ext}`]

    expect(
      paths(
        okComputer,
        `${root}/320/CD I/01 Airbag.mp3`,
        `${root}/320/CD I/02 Paranoid Android.mp3`,
        `${root}/320/CD I/folder.jpg`,
        `${root}/320/CD II/01 I Promise.mp3`,
        `${root}/320/CD II/02 Airbag (Live).mp3`,
      ),
    ).toEqual([...filed('mp3'), 'Library/Records/Radiohead/OK Computer (1997)/02 - Paranoid Android.mp3'])
    for (const folders of [
      '320/CD1',
      '320/CD I',
      'CD I',
      'CD.I',
      'Disc I',
      'MP3/CD 1',
      'MP3 320/Disc I',
      '320 kbps/CD1',
      'V0/CD 1',
      'MP3',
      'CD1/320',
    ]) {
      expect(paths(okComputer, `${root}/${folders}/01 Airbag.mp3`), folders).toEqual(filed('mp3'))
    }
    for (const folders of ['FLAC/CD I', '24bit/CD 1', 'FLAC 24-96/CD1', '24bit 96kHz/Disc 1', 'Hi-Res FLAC']) {
      expect(paths(okComputer, `${root}/${folders}/01 Airbag.flac`), folders).toEqual(filed('flac'))
    }

    for (const bad of [
      `${root}/320/CD II/01 Airbag.mp3`,
      `${root}/CD II/01 Airbag.mp3`,
      `${root}/MP3/Disc IV/01 Airbag.mp3`,
      `${root}/320/CD 2/01 Airbag.mp3`,
      `${root}/2/01 Airbag.mp3`,
      `${root}/Bonus/CD I/01 Airbag.mp3`,
      `${root}/320/Kid A/01 Airbag.mp3`,
      `${root}/CD IIII/01 Airbag.mp3`,
      `${root}/CD Image/01 Airbag.mp3`,
      'Other Artist - OK Computer/320/CD I/01 Airbag.mp3',
      'Radiohead/Kid A/320/CD I/01 Airbag.mp3',
      'OK Computer/OK Computer/FLAC/01 Airbag.flac',
    ]) {
      expect(paths(okComputer, bad), bad).toEqual([])
    }
    expect(paths({ ...okComputer, releaseTitle: 'Unknown' }, 'Kid A/320/CD I/01 Airbag.mp3')).toEqual([])
  })

  it('rejects unrelated music even if the requested album, artist or track number is present [spec: music/get/filing/track-by-number-only]', () => {
    expect(
      paths(
        album,
        'Radiohead/OK Computer/01.flac',
        'Track 01.mp3',
        '01. Nine Inch Nails - Airbag.flac',
        '01 Airbag (Karaoke Version).mp3',
        '01 - Airbag (Live).flac',
        'Other Artist/OK Computer/01 Airbag.mp3',
        'Radiohead/OK Computer/01 Airbag.m4b',
        'Radiohead/OK Computer/CD 2/01 Airbag.flac',
        'Radiohead/OK Computer/01 Airbag.constructor',
      ),
    ).toEqual([])
    expect(
      paths(
        { ...album, releaseTitle: 'Radiohead - OK Computer (Karaoke Version)' },
        'Radiohead/OK Computer/01 Airbag.mp3',
      ),
    ).toEqual([])
    expect(paths({ ...album, releaseTitle: 'Unknown' }, '01 Airbag.mp3')).toEqual([])
    for (const version of ['Live', 'Remix', 'Acoustic']) {
      const releaseTitle = `Radiohead - OK Computer (${version}) [FLAC]`
      expect(paths({ ...album, releaseTitle }, 'Radiohead/OK Computer/01 Airbag.flac')).toEqual([])
    }
  })

  it('rejects two sources for one recording, chapter or book instead of inventing extra parts', () => {
    expect(paths(album, '01 Airbag.mp3', '01 - Airbag.flac')).toEqual([])
    expect(paths(book, 'Chapter 1.mp3', '01.mp3')).toEqual([])
    expect(paths(book, 'Pride and Prejudice.m4b', 'Chapter 1.mp3')).toEqual([])
    expect(
      paths({ ...book, format: 'ebook' }, 'Pride and Prejudice.epub', 'Pride and Prejudice by Jane Austen.EPUB'),
    ).toEqual([])
  })

  it('preserves a separate file for each ebook format of the same work', () => {
    const formats = paths(
      { ...book, format: 'ebook' },
      'Pride and Prejudice.epub',
      'Pride and Prejudice.pdf',
      'Pride and Prejudice.mobi',
    )
    expect(formats).toEqual(
      ['epub', 'mobi', 'pdf'].map((ext) => `Library/Books/Jane Austen/Pride and Prejudice - Jane Austen (1813).${ext}`),
    )
  })

  it('rejects incomplete or contradictory chapter sequences before placing any part', () => {
    expect(paths(book, 'Disc 01 of 13.mp3')).toEqual([])
    expect(paths(book, '01.mp3', '03.mp3')).toEqual([])
    expect(paths(book, 'Disc 01 of 2.mp3', 'Disc 02 of 3.mp3')).toEqual([])
    expect(paths(book, 'Chapter 01 of 03.mp3', 'Chapter 2.mp3')).toEqual([])
    expect(paths(book, '02 - Chapter 2 of 2 - Emma.mp3', 'Chapter 1.mp3')).toEqual([])
    expect(paths(book, 'Chapter 1 of 1.mp3', 'Jane Austen/Pride and Prejudice/Disc 2 of 3: Emma.mp3')).toEqual([])
    expect(paths(book, 'Chapter 02.mp3')).toEqual([])
  })

  it('keeps complete chapter sets independent of totals declared for other books', () => {
    const group = 'Library/Spoken/Jane Austen/Pride and Prejudice (1813)'
    expect(
      paths(
        book,
        'Jane Austen/Emma/Chapter 02 of 13 - The Test.mp3',
        'Austen, Jane -- Emma -- Disc 03 of 13.mp3',
        '简·奥斯汀/傲慢与偏见/第１章.mp3',
        'Chapter 02 of 02.mp3',
      ),
    ).toEqual([`${group}/Chapter 01.mp3`, `${group}/Chapter 02.mp3`])
  })

  it('keeps slashes in titles and credits within a single path segment', () => {
    const acdc = {
      ...album,
      artist: 'AC/DC',
      creators: ['AC/DC'],
      title: 'A/B',
      titles: ['A/B'],
      tracks: [{ ...track, title: 'C/D' }],
    }
    expect(paths(acdc, 'AC_DC/A_B/01 C_D.flac')).toEqual(['Library/Records/AC DC/A B (1997)/01 - C D.flac'])
    const slash = { ...book, title: 'A/B', titles: ['A/B'], author: 'C/D', creators: ['C/D'], format: 'ebook' as const }
    expect(paths(slash, 'C_D/A_B.epub')).toEqual(['Library/Books/C D/A B - C D (1813).epub'])
  })

  it('reads back an attributed ebook and a standalone audiobook without a chapter group', () => {
    const ebook = paths({ ...book, format: 'ebook' }, '简·奥斯汀/傲慢與偏見.epub')
    const audio = paths(book, 'Jane Austen/Pride and Prejudice.m4b', 'Jane Austen/Emma.m4b')
    expect(ebook).toEqual(['Library/Books/Jane Austen/Pride and Prejudice - Jane Austen (1813).epub'])
    expect(audio).toEqual(['Library/Spoken/Jane Austen/Pride and Prejudice (1813).m4b'])
    for (const path of [...audio, ...ebook]) {
      expect(readBookGuess(path, '', dirs)).toMatchObject({ title: book.title, creator: book.author, year: book.year })
      expect(audiobookGroupKey(path, '', dirs)).toBeNull()
    }
  })

  it('requires work evidence for each chapter and reads it back from the one work folder [spec: books/file-names-the-book]', () => {
    const collection = { ...book, releaseTitle: 'Jane Austen Collection' }
    const archived = paths(
      collection,
      '01.mp3',
      'Jane Austen/Emma/Chapter 03.mp3',
      'Austen, Jane -- Emma -- Disc 01 of 13.mp3',
      'Austen, Jane -- Pride and Prejudice -- Disc 01 of 2.mp3',
      'Jane Austen/Pride and Prejudice/02 - Chapter 2.mp3',
      'Jane Austen/Pride and Prejudice/03 - Chapter 4.mp3',
      'Jane Austen/Pride and Prejudice/Chapter 04 - Emma.mp3',
    )
    const group = 'Library/Spoken/Jane Austen/Pride and Prejudice (1813)'
    expect(archived).toEqual([`${group}/Chapter 01.mp3`, `${group}/Chapter 02.mp3`])
    for (const path of archived) {
      expect(audiobookGroupKey(path, '', dirs)).toBe(group)
      expect(readBookGuess(path, '', dirs)).toMatchObject({ title: book.title, creator: book.author, year: book.year })
    }
    expect(paths(book, 'Chapter 1.mp3')).toEqual([`${group}/Chapter 01.mp3`])
  })

  it('keeps a numeric book title intact and rejects any path core would reinterpret', () => {
    const numeric = {
      ...book,
      title: '1984',
      titles: ['1984'],
      author: 'George Orwell',
      creators: ['George Orwell'],
      year: null,
    }
    expect(paths(numeric, 'George Orwell/1984.m4b')).toEqual(['Library/Spoken/George Orwell/1984.m4b'])
    expect(() => paths({ ...book, title: 'Chapter 5', titles: ['Chapter 5'] }, 'Jane Austen/Chapter 5.m4b')).toThrow(
      NoArchivableFilesError,
    )
  })
})
