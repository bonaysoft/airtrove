import { NoArchivableFilesError } from '@server/kernel/errors'
import { audiobookGroupKey, parseAudioPath, readAlbumGuess, readBookGuess } from '@tftt/airfin-core'
import { describe, expect, it } from 'vitest'
import { type FileTags, planArchive } from './archive'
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

function bookPlan(subject: Extract<ArchiveSubject, { kind: 'book' }>, ...sources: string[]) {
  const files = sources.map((path, fileIdx) => ({ path, fileIdx, sizeBytes: 123 }))
  return planArchive(files, bookWork(subject), dirs)
}

const austen = { ...book, format: 'ebook' } satisfies ArchiveSubject
const farm = {
  ...book,
  format: 'ebook',
  title: 'Animal Farm',
  titles: ['Animal Farm'],
  author: 'George Orwell',
  creators: ['George Orwell'],
  year: 1945,
  releaseTitle: 'Unknown',
} satisfies ArchiveSubject
const orwell = {
  ...book,
  format: 'ebook',
  title: '1984',
  titles: ['1984', 'Nineteen Eighty-Four'],
  author: '乔治·奥威尔',
  creators: ['乔治·奥威尔', 'George Orwell'],
  year: 2010,
  releaseTitle: 'Nineteen Eighty-Four (1984) by George Orwell EPUB',
} satisfies ArchiveSubject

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

  it('requires work evidence for each chapter and reads it back from the one work folder [spec: books/filing/file-names-the-book]', () => {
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

  it('files a book whose file names another year than the catalog [spec: books/filing/file-names-another-year]', () => {
    const pp = 'Library/Books/Jane Austen/Pride and Prejudice - Jane Austen (1813).epub'
    const orwellFile = bookPlan(orwell, 'Nineteen Eighty-Four (1984) by George Orwell.epub')
    expect(
      orwellFile.placements.map(({ path }) => path),
      '1',
    ).toEqual(['Library/Books/乔治·奥威尔/1984 - 乔治·奥威尔 (2010).epub'])
    expect(orwellFile.leftOut, '1').toEqual([])
    expect(paths(orwell, '1984 (1949) (2010) by George Orwell.epub'), '19').toEqual([
      'Library/Books/乔治·奥威尔/1984 - 乔治·奥威尔 (2010).epub',
    ])
    expect(paths(orwell, '1984 (1949) [1949] by George Orwell.epub'), '20').toEqual([
      'Library/Books/乔治·奥威尔/1984 - 乔治·奥威尔 (2010).epub',
    ])

    for (const file of [
      'Pride and Prejudice (1853) by Jane Austen.epub',
      'Pride and Prejudice [1853] by Jane Austen.epub',
    ]) {
      expect(paths(austen, file), `2 ${file}`).toEqual([pp])
    }

    const formats = bookPlan(
      austen,
      'Jane Austen - Pride and Prejudice (1853).epub',
      'Jane Austen - Pride and Prejudice (1853).pdf',
    )
    expect(
      formats.placements.map(({ path }) => path),
      '3',
    ).toEqual([
      'Library/Books/Jane Austen/Pride and Prejudice - Jane Austen (1813).epub',
      'Library/Books/Jane Austen/Pride and Prejudice - Jane Austen (1813).pdf',
    ])
    expect(formats.leftOut, '3').toEqual([])

    expect(
      bookPlan(austen, 'Jane Austen/Pride and Prejudice (1853)/Pride and Prejudice.epub').placements.map(
        ({ path }) => path,
      ),
      '4',
    ).toEqual([pp])

    const release = { ...austen, releaseTitle: 'Jane Austen - Pride and Prejudice (1853) EPUB' }
    expect(
      bookPlan(release, 'Pride and Prejudice.epub').placements.map(({ path }) => path),
      '5',
    ).toEqual([pp])

    const noYear = { ...austen, year: null }
    expect(
      bookPlan(noYear, 'Jane Austen - Pride and Prejudice (1853).epub').placements.map(({ path }) => path),
      '6',
    ).toEqual(['Library/Books/Jane Austen/Pride and Prejudice - Jane Austen.epub'])

    const unknown = { ...book, releaseTitle: 'Unknown' }
    expect(
      bookPlan(
        unknown,
        'Jane Austen/Pride and Prejudice (1853)/Chapter 1.mp3',
        'Jane Austen/Pride and Prejudice (1853)/Chapter 2.mp3',
      ).placements.map(({ path }) => path),
      '7 folder',
    ).toEqual([
      'Library/Spoken/Jane Austen/Pride and Prejudice (1813)/Chapter 01.mp3',
      'Library/Spoken/Jane Austen/Pride and Prejudice (1813)/Chapter 02.mp3',
    ])
    expect(
      bookPlan(
        unknown,
        'Austen, Jane -- Pride and Prejudice (1853) -- Disc 01 of 2.mp3',
        'Austen, Jane -- Pride and Prejudice (1853) -- Disc 02 of 2.mp3',
      ).placements.map(({ path }) => path),
      '7 name',
    ).toEqual([
      'Library/Spoken/Jane Austen/Pride and Prejudice (1813)/Chapter 01.mp3',
      'Library/Spoken/Jane Austen/Pride and Prejudice (1813)/Chapter 02.mp3',
    ])
  })

  it('reads a bracketed number that is the title as the title, not as a year [spec: books/filing/file-names-another-year]', () => {
    expect(paths(orwell, 'George Orwell (1984).epub'), '8').toEqual([
      'Library/Books/乔治·奥威尔/1984 - 乔治·奥威尔 (2010).epub',
    ])
    expect(paths(orwell, '1984 (1949) by George Orwell.epub'), '9').toEqual([
      'Library/Books/乔治·奥威尔/1984 - 乔治·奥威尔 (2010).epub',
    ])
    expect(paths(orwell, 'Nineteen Eighty-Four (1984) (1949) by George Orwell.epub'), '18').toEqual([
      'Library/Books/乔治·奥威尔/1984 - 乔治·奥威尔 (2010).epub',
    ])
    const bond = { ...orwell, title: '007', titles: ['007'] }
    expect(paths(bond, '007 (007) by George Orwell.epub'), 'title number as text').toEqual([
      'Library/Books/乔治·奥威尔/007 - 乔治·奥威尔 (2010).epub',
    ])

    const pair = bookPlan(
      orwell,
      'Nineteen Eighty-Four (1984) by George Orwell.epub',
      '1984 (1949) by George Orwell.pdf',
    )
    expect(
      pair.placements.map(({ path }) => path),
      '10',
    ).toEqual(['Library/Books/乔治·奥威尔/1984 - 乔治·奥威尔 (2010).epub'])
    expect(pair.leftOut, '10').toEqual([{ path: '1984 (1949) by George Orwell.pdf', reason: 'not-this-book' }])

    const none = bookPlan(
      orwell,
      'Animal Farm (1984) by George Orwell.epub',
      'Nineteen Eighty-Four (1984) by Aldous Huxley.epub',
    )
    expect(none.placements, '11').toEqual([])
    expect(none.leftOut, '11').toEqual([
      { path: 'Animal Farm (1984) by George Orwell.epub', reason: 'not-this-book' },
      { path: 'Nineteen Eighty-Four (1984) by Aldous Huxley.epub', reason: 'not-this-book' },
    ])
  })

  it('lets the year tell apart files of one download [spec: books/filing/year-tells-files-apart]', () => {
    const withCatalog = bookPlan(
      austen,
      'Jane Austen - Pride and Prejudice (1813).epub',
      'Jane Austen - Pride and Prejudice (1853).epub',
    )
    expect(
      withCatalog.placements.map(({ sourcePath }) => sourcePath),
      '12 catalog',
    ).toEqual(['Jane Austen - Pride and Prejudice (1813).epub'])
    expect(withCatalog.leftOut, '12 catalog').toEqual([
      { path: 'Jane Austen - Pride and Prejudice (1853).epub', reason: 'not-this-book' },
    ])

    const withoutYear = bookPlan(
      austen,
      'Jane Austen - Pride and Prejudice.epub',
      'Jane Austen - Pride and Prejudice (1853).epub',
    )
    expect(
      withoutYear.placements.map(({ sourcePath }) => sourcePath),
      '12 no year',
    ).toEqual(['Jane Austen - Pride and Prejudice.epub'])
    expect(withoutYear.leftOut, '12 no year').toEqual([
      { path: 'Jane Austen - Pride and Prejudice (1853).epub', reason: 'not-this-book' },
    ])

    const twoYears = bookPlan(
      austen,
      'Jane Austen - Pride and Prejudice (1853).epub',
      'Jane Austen - Pride and Prejudice (1894).pdf',
    )
    expect(twoYears.placements, '13').toEqual([])
    expect(twoYears.leftOut, '13').toEqual([
      { path: 'Jane Austen - Pride and Prejudice (1853).epub', reason: 'not-this-book' },
      { path: 'Jane Austen - Pride and Prejudice (1894).pdf', reason: 'not-this-book' },
    ])

    const twoInOne = bookPlan(austen, 'Jane Austen - Pride and Prejudice (1853) [1894].epub')
    expect(twoInOne.placements, '14').toEqual([])
    expect(twoInOne.leftOut, '14').toEqual([
      { path: 'Jane Austen - Pride and Prejudice (1853) [1894].epub', reason: 'not-this-book' },
    ])

    const folderYear = bookPlan(
      orwell,
      'George Orwell/1984 (1949)/1984 (2010).epub',
      'George Orwell/1984 (1949)/1984 (1949).pdf',
    )
    expect(
      folderYear.placements.map(({ path }) => path),
      '21',
    ).toEqual([
      'Library/Books/乔治·奥威尔/1984 - 乔治·奥威尔 (2010).epub',
      'Library/Books/乔治·奥威尔/1984 - 乔治·奥威尔 (2010).pdf',
    ])
    expect(folderYear.leftOut, '21').toEqual([])

    const chapters = bookPlan(
      { ...book, releaseTitle: 'Unknown' },
      'Jane Austen/Pride and Prejudice (1813)/Disc 1 of 2.mp3',
      'Jane Austen/Pride and Prejudice (1813)/Disc 2 of 2.mp3',
      'Jane Austen/Pride and Prejudice (1853)/Disc 1 of 11.mp3',
    )
    expect(
      chapters.placements.map(({ path }) => path),
      '15',
    ).toEqual([
      'Library/Spoken/Jane Austen/Pride and Prejudice (1813)/Chapter 01.mp3',
      'Library/Spoken/Jane Austen/Pride and Prejudice (1813)/Chapter 02.mp3',
    ])
    expect(chapters.leftOut, '15').toEqual([
      { path: 'Jane Austen/Pride and Prejudice (1853)/Disc 1 of 11.mp3', reason: 'not-this-book' },
    ])
  })

  it('refuses a book file whose brackets hold more than a year [spec: books/filing/file-names-another-year]', () => {
    for (const brackets of ['(Annotated)', '(2nd Edition)', '(Book 2)', '(1853-1854)', '(18530)', '(0853)']) {
      const file = `Jane Austen - Pride and Prejudice ${brackets}.epub`
      const plan = bookPlan(austen, file)
      expect(plan.placements, `16 ${brackets}`).toEqual([])
      expect(plan.leftOut, `16 ${brackets}`).toEqual([{ path: file, reason: 'not-this-book' }])
    }
  })

  it('files a book whose release folder names several formats [spec: books/filing/file-names-the-book]', () => {
    const folder = 'George Orwell - Animal Farm [1945] [EPUB-MOBI-PDF]'
    const plan = bookPlan(farm, `${folder}/Animal Farm.epub`, `${folder}/Animal Farm.mobi`, `${folder}/Animal Farm.pdf`)
    expect(plan.placements.map(({ path }) => path)).toEqual([
      'Library/Books/George Orwell/Animal Farm - George Orwell (1945).epub',
      'Library/Books/George Orwell/Animal Farm - George Orwell (1945).mobi',
      'Library/Books/George Orwell/Animal Farm - George Orwell (1945).pdf',
    ])
    expect(plan.leftOut).toEqual([])
  })

  it('files a book whose folder or release names only formats in its tags [spec: books/filing/file-names-the-book]', () => {
    const filed = 'Library/Books/George Orwell/Animal Farm - George Orwell (1945).epub'
    for (const tag of [
      '[EPUB-MOBI-PDF]',
      '[MOBI]',
      '[AZW3]',
      '[EPUB+MOBI]',
      '[EPUB, MOBI, PDF]',
      '[EPUB MOBI AZW3]',
      '(epub, mobi)',
      '[EPUB] [MOBI]',
      '[1944] [EPUB-MOBI]',
      'EPUB MOBI PDF',
      'EPUB-MOBI',
      'MOBI',
    ]) {
      expect(paths(farm, `George Orwell - Animal Farm ${tag}/Animal Farm.epub`), tag).toEqual([filed])
    }
    expect(
      paths({ ...farm, releaseTitle: 'George Orwell - Animal Farm [EPUB-MOBI-PDF]' }, 'Animal Farm.epub'),
      'release',
    ).toEqual([filed])
    expect(paths(farm, 'George Orwell - Animal Farm [EPUB-MOBI].epub'), 'file').toEqual([filed])
  })

  it('files an audiobook whose folder names several audio formats [spec: books/filing/file-names-the-book]', () => {
    const chapters = bookPlan(
      { ...book, releaseTitle: 'Unknown' },
      'Jane Austen - Pride and Prejudice [MP3-M4B]/Chapter 1.mp3',
      'Jane Austen - Pride and Prejudice [MP3-M4B]/Chapter 2.mp3',
    )
    expect(chapters.placements.map(({ path }) => path)).toEqual([
      'Library/Spoken/Jane Austen/Pride and Prejudice (1813)/Chapter 01.mp3',
      'Library/Spoken/Jane Austen/Pride and Prejudice (1813)/Chapter 02.mp3',
    ])
    expect(chapters.leftOut).toEqual([])
    const single = bookPlan(
      { ...book, releaseTitle: 'Unknown' },
      'Jane Austen - Pride and Prejudice [MP3 64kbps, M4B]/Pride and Prejudice.m4b',
    )
    expect(single.placements.map(({ path }) => path)).toEqual([
      'Library/Spoken/Jane Austen/Pride and Prejudice (1813).m4b',
    ])
    expect(single.leftOut).toEqual([])
  })

  it('refuses another work or author beside a folder naming several formats [spec: books/filing/file-names-the-book]', () => {
    for (const file of [
      'George Orwell - 1984 [EPUB-MOBI-PDF]/Animal Farm.epub',
      'Aldous Huxley - Animal Farm [EPUB-MOBI-PDF]/Animal Farm.epub',
      'George Orwell - Animal Farm [EPUB-MOBI-PDF]/1984.epub',
      'Animal Farm [EPUB-MOBI-PDF]/Animal Farm.epub',
    ]) {
      const plan = bookPlan(farm, file)
      expect(plan.placements, file).toEqual([])
      expect(plan.leftOut, file).toEqual([{ path: file, reason: 'not-this-book' }])
    }
  })

  it('refuses a folder whose tag holds more than formats [spec: books/filing/file-names-the-book]', () => {
    for (const tag of ['[EPUB-MOBI Annotated]', '[Annotated EPUB]', '[EPUB-1984]', '[EPUB-MOBI Book 2]']) {
      const file = `George Orwell - Animal Farm ${tag}/Animal Farm.epub`
      const plan = bookPlan(farm, file)
      expect(plan.placements, tag).toEqual([])
      expect(plan.leftOut, tag).toEqual([{ path: file, reason: 'not-this-book' }])
    }
  })

  it('files a book whose title ends in a format word [spec: books/filing/file-names-the-book]', () => {
    const formatting = { ...farm, title: 'Formatting for MOBI', titles: ['Formatting for MOBI'] }
    const filed = 'Library/Books/George Orwell/Formatting for MOBI - George Orwell (1945).epub'
    expect(paths(formatting, 'George Orwell - Formatting for MOBI.epub')).toEqual([filed])
    expect(
      paths({ ...formatting, releaseTitle: 'George Orwell - Formatting for MOBI EPUB' }, 'Formatting for MOBI.epub'),
    ).toEqual([filed])
    expect(paths(formatting, 'George Orwell - Formatting for MOBI [EPUB-MOBI]/Formatting for MOBI.epub')).toEqual([
      filed,
    ])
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

describe('an audiobook filed by its tags [spec: books/filing/audiobook-filed-by-tags]', () => {
  const group = 'Library/Spoken/Jane Austen/Pride and Prejudice (1813)'
  const pp = { album: 'Pride and Prejudice', artist: 'Jane Austen' }
  const unknown: Extract<ArchiveSubject, { kind: 'book' }> = { ...book, releaseTitle: 'Unknown' }

  function planTagged(entries: Array<{ path: string; tags?: FileTags }>) {
    return planArchive(
      entries.map(({ path, tags }, fileIdx) => ({
        path,
        fileIdx,
        sizeBytes: 123,
        ...(tags ? { tags } : {}),
      })),
      bookWork(unknown),
      dirs,
    )
  }

  const filed = (plan: ReturnType<typeof planTagged>) =>
    plan.placements.map(({ sourcePath, path }) => [sourcePath, path])

  it('files an audiobook by the chapter numbers in its tags', () => {
    const plan = planTagged([
      { path: 'r/pp_c.mp3', tags: { ...pp, trackNumber: 3, title: 'Chapters 7-9' } },
      { path: 'r/pp_a.mp3', tags: { ...pp, trackNumber: 1, title: 'Chapters 1-3' } },
      { path: 'r/pp_b.mp3', tags: { ...pp, trackNumber: 2, title: 'Chapters 4-6' } },
    ])
    expect(filed(plan)).toEqual([
      ['r/pp_a.mp3', `${group}/Chapter 01.mp3`],
      ['r/pp_b.mp3', `${group}/Chapter 02.mp3`],
      ['r/pp_c.mp3', `${group}/Chapter 03.mp3`],
    ])
    expect(plan.leftOut).toEqual([])
  })

  it("accepts every way a file's tags name the book and its author", () => {
    const variants: FileTags[] = [
      { album: 'Pride and Prejudice', artist: 'Rosamund Pike', albumArtist: 'Jane Austen' },
      { album: 'Pride and Prejudice', artist: 'Jane Austen (read by X)' },
      { album: 'Pride and Prejudice', artist: 'Austen, Jane' },
      { album: '傲慢与偏见', artist: '简·奥斯汀' },
      { album: 'Pride and Prejudice (Unabridged)', artist: 'Jane Austen' },
      { album: 'Pride and Prejudice [MP3]', artist: 'Jane Austen' },
      { album: 'Pride and Prejudice (1853)', artist: 'Jane Austen' },
    ]
    for (const tags of variants) {
      const plan = planTagged([
        { path: 'r/a.mp3', tags: { ...tags, trackNumber: 1 } },
        { path: 'r/b.mp3', tags: { ...tags, trackNumber: 2 } },
      ])
      expect(filed(plan), JSON.stringify(tags)).toEqual([
        ['r/a.mp3', `${group}/Chapter 01.mp3`],
        ['r/b.mp3', `${group}/Chapter 02.mp3`],
      ])
      expect(plan.leftOut, JSON.stringify(tags)).toEqual([])
    }
  })

  it('never files a file whose tags name another book, another author or no album', () => {
    const variants: FileTags[] = [
      { album: 'Pride and Prejudice and Zombies', artist: 'Jane Austen' },
      { album: 'Emma', artist: 'Jane Austen' },
      { album: 'Pride and Prejudice (Abridged)', artist: 'Jane Austen' },
      { album: 'Pride and Prejudice Study Guide', artist: 'Jane Austen' },
      { album: 'Unknown Album', artist: 'Jane Austen' },
      { album: 'Pride and Prejudice', artist: 'Seth Grahame-Smith' },
      { album: 'Pride and Prejudice' },
      { artist: 'Jane Austen' },
    ]
    for (const tags of variants) {
      const plan = planTagged([
        { path: 'r/a.mp3', tags: { ...tags, trackNumber: 1 } },
        { path: 'r/b.mp3', tags: { ...tags, trackNumber: 2 } },
      ])
      expect(filed(plan), JSON.stringify(tags)).toEqual([])
      expect(plan.leftOut, JSON.stringify(tags)).toEqual([
        { path: 'r/a.mp3', reason: 'not-this-book' },
        { path: 'r/b.mp3', reason: 'not-this-book' },
      ])
    }
  })

  it('files a single tagged file as the whole book unless its tag numbers it as a chapter', () => {
    const single = (tags: FileTags) => planTagged([{ path: 'r/audio.m4b', tags }])
    for (const tags of [{ ...pp, title: 'Pride and Prejudice' }, { ...pp, trackNumber: 1 }, { ...pp }]) {
      const plan = single(tags)
      expect(filed(plan), JSON.stringify(tags)).toEqual([['r/audio.m4b', `${group}.m4b`]])
      expect(plan.leftOut, JSON.stringify(tags)).toEqual([])
    }
    const chapter = single({ ...pp, title: 'Chapter 1', trackNumber: 1 })
    expect(filed(chapter)).toEqual([['r/audio.m4b', `${group}/Chapter 01.m4b`]])
    expect(chapter.leftOut).toEqual([])
    const gap = single({ ...pp, title: 'Pride and Prejudice', trackNumber: 3 })
    expect(filed(gap)).toEqual([])
    expect(gap.leftOut).toEqual([{ path: 'r/audio.m4b', reason: 'chapter-gap' }])
  })

  it('numbers tagged files across discs and refuses a gap or a repeat in the disc sequence', () => {
    const disc = (path: string, discNumber: number, trackNumber: number) => ({
      path,
      tags: { ...pp, discNumber, trackNumber },
    })
    const sequential = planTagged([
      disc('r/d1t1.mp3', 1, 1),
      disc('r/d1t2.mp3', 1, 2),
      disc('r/d2t1.mp3', 2, 1),
      disc('r/d2t2.mp3', 2, 2),
    ])
    expect(filed(sequential)).toEqual([
      ['r/d1t1.mp3', `${group}/Chapter 01.mp3`],
      ['r/d1t2.mp3', `${group}/Chapter 02.mp3`],
      ['r/d2t1.mp3', `${group}/Chapter 03.mp3`],
      ['r/d2t2.mp3', `${group}/Chapter 04.mp3`],
    ])
    expect(sequential.leftOut).toEqual([])

    const continuous = planTagged([
      disc('r/d1t1.mp3', 1, 1),
      disc('r/d1t2.mp3', 1, 2),
      disc('r/d2t3.mp3', 2, 3),
      disc('r/d2t4.mp3', 2, 4),
    ])
    expect(filed(continuous)).toEqual([
      ['r/d1t1.mp3', `${group}/Chapter 01.mp3`],
      ['r/d1t2.mp3', `${group}/Chapter 02.mp3`],
      ['r/d2t3.mp3', `${group}/Chapter 03.mp3`],
      ['r/d2t4.mp3', `${group}/Chapter 04.mp3`],
    ])
    expect(continuous.leftOut).toEqual([])

    const gap = planTagged([
      disc('r/d1t1.mp3', 1, 1),
      disc('r/d1t2.mp3', 1, 2),
      disc('r/d3t1.mp3', 3, 1),
      disc('r/d3t2.mp3', 3, 2),
    ])
    expect(filed(gap)).toEqual([])
    expect(gap.leftOut).toEqual([
      { path: 'r/d1t1.mp3', reason: 'duplicate-position' },
      { path: 'r/d1t2.mp3', reason: 'duplicate-position' },
      { path: 'r/d3t1.mp3', reason: 'duplicate-position' },
      { path: 'r/d3t2.mp3', reason: 'duplicate-position' },
    ])

    const otherBook = planTagged([
      disc('r/d1t1.mp3', 1, 1),
      disc('r/d1t2.mp3', 1, 2),
      disc('r/d2t1.mp3', 2, 1),
      disc('r/d2t2.mp3', 2, 2),
      { path: 'r/emma.mp3', tags: { album: 'Emma', artist: 'Jane Austen' } },
    ])
    expect(filed(otherBook)).toEqual([])
    expect(otherBook.leftOut).toEqual([
      { path: 'r/d1t1.mp3', reason: 'duplicate-position' },
      { path: 'r/d1t2.mp3', reason: 'duplicate-position' },
      { path: 'r/d2t1.mp3', reason: 'duplicate-position' },
      { path: 'r/d2t2.mp3', reason: 'duplicate-position' },
      { path: 'r/emma.mp3', reason: 'not-this-book' },
    ])
  })

  it('falls back to chapter labels in titles and file names when track numbers repeat or are missing', () => {
    const byTitle = planTagged([
      { path: 'r/x.mp3', tags: { ...pp, trackNumber: 1, title: 'Chapter 1' } },
      { path: 'r/y.mp3', tags: { ...pp, trackNumber: 1, title: 'Chapter 2' } },
    ])
    expect(filed(byTitle)).toEqual([
      ['r/x.mp3', `${group}/Chapter 01.mp3`],
      ['r/y.mp3', `${group}/Chapter 02.mp3`],
    ])
    expect(byTitle.leftOut).toEqual([])

    const byName = planTagged([
      { path: 'r/01.mp3', tags: { ...pp } },
      { path: 'r/02.mp3', tags: { ...pp } },
    ])
    expect(filed(byName)).toEqual([
      ['r/01.mp3', `${group}/Chapter 01.mp3`],
      ['r/02.mp3', `${group}/Chapter 02.mp3`],
    ])
    expect(byName.leftOut).toEqual([])
  })

  it('files an audiobook by leading chapter numbers in its titles when it has no track numbers', () => {
    const plan = planTagged(
      Array.from({ length: 13 }, (_, index) => ({
        path: `r/audio_${String.fromCharCode(97 + index)}.mp3`,
        tags: { ...pp, title: `${String(index + 1).padStart(2, '0')} - Chapter ${index + 1}` },
      })),
    )
    expect(filed(plan)).toEqual(
      Array.from({ length: 13 }, (_, index) => [
        `r/audio_${String.fromCharCode(97 + index)}.mp3`,
        `${group}/Chapter ${String(index + 1).padStart(2, '0')}.mp3`,
      ]),
    )
    expect(plan.leftOut).toEqual([])
  })

  it('keeps track numbers ahead of leading title numbers', () => {
    const plan = planTagged([
      { path: 'r/a.mp3', tags: { ...pp, trackNumber: 2, title: '01 - Laying Plans' } },
      { path: 'r/b.mp3', tags: { ...pp, trackNumber: 1, title: '02 - Waging War' } },
    ])
    expect(filed(plan)).toEqual([
      ['r/b.mp3', `${group}/Chapter 01.mp3`],
      ['r/a.mp3', `${group}/Chapter 02.mp3`],
    ])
    expect(plan.leftOut).toEqual([])
  })

  it('refuses leading title numbers with a gap, a repeat, a missing number or a number inside the title', () => {
    const titled = (path: string, title: string) => ({ path, tags: { ...pp, title } })
    const gap = planTagged([
      titled('r/a.mp3', '01 - Laying Plans'),
      titled('r/b.mp3', '02 - Waging War'),
      titled('r/c.mp3', '04 - The Use of Spies'),
    ])
    expect(filed(gap)).toEqual([])
    expect(gap.leftOut).toEqual([
      { path: 'r/a.mp3', reason: 'chapter-gap' },
      { path: 'r/b.mp3', reason: 'chapter-gap' },
      { path: 'r/c.mp3', reason: 'chapter-gap' },
    ])

    const repeated = planTagged([
      titled('r/a.mp3', '01 - Laying Plans'),
      titled('r/b.mp3', '02 - Waging War'),
      titled('r/c.mp3', '02 - Waging War'),
    ])
    expect(filed(repeated)).toEqual([])
    expect(repeated.leftOut).toEqual([
      { path: 'r/a.mp3', reason: 'chapter-gap' },
      { path: 'r/b.mp3', reason: 'chapter-gap' },
      { path: 'r/c.mp3', reason: 'chapter-gap' },
    ])

    const missing = planTagged([titled('r/a.mp3', '01 - Laying Plans'), titled('r/b.mp3', 'Laying Plans')])
    expect(filed(missing)).toEqual([])
    expect(missing.leftOut).toEqual([
      { path: 'r/a.mp3', reason: 'chapter-gap' },
      { path: 'r/b.mp3', reason: 'chapter-gap' },
    ])

    const inside = planTagged([titled('r/a.mp3', 'Book 1 of the Series'), titled('r/b.mp3', 'Book 2 of the Series')])
    expect(filed(inside)).toEqual([])
    expect(inside.leftOut).toEqual([
      { path: 'r/a.mp3', reason: 'chapter-gap' },
      { path: 'r/b.mp3', reason: 'chapter-gap' },
    ])
  })

  it('lets tags place files ahead of the names that place them', () => {
    const otherFolder = planTagged([
      { path: 'Jane Austen/Emma/Chapter 01.mp3', tags: { ...pp, trackNumber: 1 } },
      { path: 'Jane Austen/Emma/Chapter 02.mp3', tags: { ...pp, trackNumber: 2 } },
    ])
    expect(filed(otherFolder)).toEqual([
      ['Jane Austen/Emma/Chapter 01.mp3', `${group}/Chapter 01.mp3`],
      ['Jane Austen/Emma/Chapter 02.mp3', `${group}/Chapter 02.mp3`],
    ])
    expect(otherFolder.leftOut).toEqual([])

    const swapped = planTagged([
      { path: 'Jane Austen/Pride and Prejudice/Chapter 01.mp3', tags: { ...pp, trackNumber: 2 } },
      { path: 'Jane Austen/Pride and Prejudice/Chapter 02.mp3', tags: { ...pp, trackNumber: 1 } },
    ])
    expect(filed(swapped)).toEqual([
      ['Jane Austen/Pride and Prejudice/Chapter 02.mp3', `${group}/Chapter 01.mp3`],
      ['Jane Austen/Pride and Prejudice/Chapter 01.mp3', `${group}/Chapter 02.mp3`],
    ])
    expect(swapped.leftOut).toEqual([])
  })

  it('keeps filing by names when the tags do not place the files or names already do', () => {
    const names = ['Jane Austen/Pride and Prejudice/Chapter 01.mp3', 'Jane Austen/Pride and Prejudice/Chapter 02.mp3']
    const cases: Array<[FileTags | undefined, FileTags | undefined]> = [
      [undefined, undefined],
      [
        { album: 'Emma', artist: 'Jane Austen' },
        { album: 'Emma', artist: 'Jane Austen' },
      ],
      [{ album: 'Pride and Prejudice' }, { album: 'Pride and Prejudice' }],
      [
        { ...pp, trackNumber: 1 },
        { ...pp, trackNumber: 1 },
      ],
      [
        { ...pp, trackNumber: 7 },
        { ...pp, trackNumber: 9 },
      ],
    ]
    for (const [first, second] of cases) {
      const plan = planTagged([
        { path: names[0]!, ...(first ? { tags: first } : {}) },
        { path: names[1]!, ...(second ? { tags: second } : {}) },
      ])
      expect(filed(plan), JSON.stringify([first, second])).toEqual([
        [names[0]!, `${group}/Chapter 01.mp3`],
        [names[1]!, `${group}/Chapter 02.mp3`],
      ])
      expect(plan.leftOut, JSON.stringify([first, second])).toEqual([])
    }

    for (const tags of [
      { ...pp, trackNumber: 3 },
      { ...pp, trackNumber: 1, title: 'Opening Credits' },
    ]) {
      const plan = planTagged([{ path: 'Jane Austen/Pride and Prejudice.m4b', tags }])
      expect(filed(plan), JSON.stringify(tags)).toEqual([['Jane Austen/Pride and Prejudice.m4b', `${group}.m4b`]])
      expect(plan.leftOut, JSON.stringify(tags)).toEqual([])
    }

    const withIntro = planTagged([
      { path: names[0]!, tags: { ...pp, trackNumber: 1 } },
      { path: names[1]!, tags: { ...pp, trackNumber: 2 } },
      { path: 'Jane Austen/Pride and Prejudice/intro.mp3' },
    ])
    expect(filed(withIntro)).toEqual([
      [names[0]!, `${group}/Chapter 01.mp3`],
      [names[1]!, `${group}/Chapter 02.mp3`],
    ])
    expect(withIntro.leftOut).toEqual([{ path: 'Jane Austen/Pride and Prejudice/intro.mp3', reason: 'not-this-book' }])
  })

  it('files a tagged set when other files are named or tagged as another book, and stops when a file is undecided', () => {
    const tagged = [
      { path: 'r/pp_a.mp3', tags: { ...pp, trackNumber: 1 } },
      { path: 'r/pp_b.mp3', tags: { ...pp, trackNumber: 2 } },
    ]
    const named = planTagged([...tagged, { path: 'Jane Austen/Pride and Prejudice/Chapter 03.mp3' }])
    expect(filed(named)).toEqual([
      ['r/pp_a.mp3', `${group}/Chapter 01.mp3`],
      ['r/pp_b.mp3', `${group}/Chapter 02.mp3`],
      ['Jane Austen/Pride and Prejudice/Chapter 03.mp3', `${group}/Chapter 03.mp3`],
    ])
    expect(named.leftOut).toEqual([])

    const opaque = planTagged([...tagged, { path: 'r/y.mp3' }])
    expect(filed(opaque)).toEqual([])
    expect(opaque.leftOut).toEqual([
      { path: 'r/pp_a.mp3', reason: 'chapter-gap' },
      { path: 'r/pp_b.mp3', reason: 'chapter-gap' },
      { path: 'r/y.mp3', reason: 'not-this-book' },
    ])

    const noArtist = planTagged([
      ...tagged,
      { path: 'r/y.mp3', tags: { album: 'Pride and Prejudice', trackNumber: 3 } },
    ])
    expect(filed(noArtist)).toEqual([])
    expect(noArtist.leftOut).toEqual([
      { path: 'r/pp_a.mp3', reason: 'chapter-gap' },
      { path: 'r/pp_b.mp3', reason: 'chapter-gap' },
      { path: 'r/y.mp3', reason: 'not-this-book' },
    ])

    const otherBook = planTagged([
      ...tagged,
      { path: 'r/y.mp3', tags: { album: 'Emma', artist: 'Jane Austen', trackNumber: 3 } },
    ])
    expect(filed(otherBook)).toEqual([
      ['r/pp_a.mp3', `${group}/Chapter 01.mp3`],
      ['r/pp_b.mp3', `${group}/Chapter 02.mp3`],
    ])
    expect(otherBook.leftOut).toEqual([{ path: 'r/y.mp3', reason: 'not-this-book' }])
  })

  it('leaves out a tagged chapter set with a gap or a repeated track', () => {
    const gap = planTagged([
      { path: 'r/a.mp3', tags: { ...pp, trackNumber: 1 } },
      { path: 'r/b.mp3', tags: { ...pp, trackNumber: 3 } },
    ])
    expect(filed(gap)).toEqual([])
    expect(gap.leftOut).toEqual([
      { path: 'r/a.mp3', reason: 'chapter-gap' },
      { path: 'r/b.mp3', reason: 'chapter-gap' },
    ])

    const repeated = planTagged([
      { path: 'r/a.mp3', tags: { ...pp, trackNumber: 1 } },
      { path: 'r/b.mp3', tags: { ...pp, trackNumber: 2 } },
      { path: 'r/c.mp3', tags: { ...pp, trackNumber: 2 } },
    ])
    expect(filed(repeated)).toEqual([])
    expect(repeated.leftOut).toEqual([
      { path: 'r/a.mp3', reason: 'duplicate-position' },
      { path: 'r/b.mp3', reason: 'duplicate-position' },
      { path: 'r/c.mp3', reason: 'duplicate-position' },
    ])
  })

  it('tells tagged editions apart by the year in the album tag', () => {
    const mixed = planTagged([
      { path: 'r/a.mp3', tags: { album: 'Pride and Prejudice (1813)', artist: 'Jane Austen', trackNumber: 1 } },
      { path: 'r/b.mp3', tags: { album: 'Pride and Prejudice (1813)', artist: 'Jane Austen', trackNumber: 2 } },
      { path: 'r/c.mp3', tags: { album: 'Pride and Prejudice (1853)', artist: 'Jane Austen', trackNumber: 3 } },
    ])
    expect(filed(mixed)).toEqual([
      ['r/a.mp3', `${group}/Chapter 01.mp3`],
      ['r/b.mp3', `${group}/Chapter 02.mp3`],
    ])
    expect(mixed.leftOut).toEqual([{ path: 'r/c.mp3', reason: 'not-this-book' }])

    const different = planTagged([
      { path: 'r/a.mp3', tags: { album: 'Pride and Prejudice (1853)', artist: 'Jane Austen', trackNumber: 1 } },
      { path: 'r/b.mp3', tags: { album: 'Pride and Prejudice (1894)', artist: 'Jane Austen', trackNumber: 2 } },
    ])
    expect(filed(different)).toEqual([])
    expect(different.leftOut).toEqual([
      { path: 'r/a.mp3', reason: 'not-this-book' },
      { path: 'r/b.mp3', reason: 'not-this-book' },
    ])
  })

  it('does not identify an ebook by its tags', () => {
    const plan = planArchive(
      [
        {
          path: 'x.epub',
          fileIdx: 0,
          sizeBytes: 123,
          tags: { ...pp, trackNumber: 1 },
        },
      ],
      bookWork({ ...book, format: 'ebook', releaseTitle: 'Unknown' }),
      dirs,
    )
    expect(filed(plan)).toEqual([])
    expect(plan.leftOut).toEqual([{ path: 'x.epub', reason: 'not-this-book' }])
  })

  it('stops a tagged set when a tagged file is not placed by names and an undecided file sits beside it', () => {
    const plan = planTagged([
      { path: 'r/pp_a.mp3', tags: { ...pp, trackNumber: 1 } },
      { path: 'r/pp_b.mp3', tags: { ...pp, trackNumber: 2 } },
      { path: 'Jane Austen/Pride and Prejudice/Chapter 03.mp3' },
      { path: 'r/y.mp3' },
    ])
    expect(filed(plan)).toEqual([])
    expect(plan.leftOut).toEqual([
      { path: 'r/pp_a.mp3', reason: 'not-this-book' },
      { path: 'r/pp_b.mp3', reason: 'not-this-book' },
      { path: 'r/y.mp3', reason: 'not-this-book' },
      { path: 'Jane Austen/Pride and Prejudice/Chapter 03.mp3', reason: 'chapter-gap' },
    ])
  })

  it('refuses a tagged chapter set whose file names declare a total it does not reach', () => {
    const named = planTagged([
      { path: 'Jane Austen/Pride and Prejudice/Disc 01 of 3.mp3', tags: { ...pp, trackNumber: 1 } },
      { path: 'Jane Austen/Pride and Prejudice/Disc 02 of 3.mp3', tags: { ...pp, trackNumber: 2 } },
    ])
    expect(filed(named)).toEqual([])
    expect(named.leftOut).toEqual([
      { path: 'Jane Austen/Pride and Prejudice/Disc 01 of 3.mp3', reason: 'chapter-count-mismatch' },
      { path: 'Jane Austen/Pride and Prejudice/Disc 02 of 3.mp3', reason: 'chapter-count-mismatch' },
    ])
    const opaque = planTagged([
      { path: 'r/Disc 01 of 3.mp3', tags: { ...pp, trackNumber: 1 } },
      { path: 'r/Disc 02 of 3.mp3', tags: { ...pp, trackNumber: 2 } },
    ])
    expect(filed(opaque)).toEqual([])
    expect(opaque.leftOut).toEqual([
      { path: 'r/Disc 01 of 3.mp3', reason: 'chapter-count-mismatch' },
      { path: 'r/Disc 02 of 3.mp3', reason: 'chapter-count-mismatch' },
    ])
  })

  it('accepts text after a declared total in a tagged file name, and refuses a wrong total', () => {
    const matching = planTagged([
      { path: 'r/Chapter 1 of 2 - One.mp3', tags: { ...pp, trackNumber: 1 } },
      { path: 'r/Chapter 2 of 2 - Two.mp3', tags: { ...pp, trackNumber: 2 } },
    ])
    expect(filed(matching)).toEqual([
      ['r/Chapter 1 of 2 - One.mp3', `${group}/Chapter 01.mp3`],
      ['r/Chapter 2 of 2 - Two.mp3', `${group}/Chapter 02.mp3`],
    ])
    expect(matching.leftOut).toEqual([])
    const wrong = planTagged([
      { path: 'r/Chapter 1 of 3 - One.mp3', tags: { ...pp, trackNumber: 1 } },
      { path: 'r/Chapter 2 of 3 - Two.mp3', tags: { ...pp, trackNumber: 2 } },
    ])
    expect(filed(wrong)).toEqual([])
    expect(wrong.leftOut).toEqual([
      { path: 'r/Chapter 1 of 3 - One.mp3', reason: 'chapter-count-mismatch' },
      { path: 'r/Chapter 2 of 3 - Two.mp3', reason: 'chapter-count-mismatch' },
    ])
  })

  it('ignores declared totals that disagree with the chapter the tags give', () => {
    const plan = planTagged([
      { path: 'r/CD 1 of 2 - Track 01.mp3', tags: { ...pp, trackNumber: 1 } },
      { path: 'r/CD 1 of 2 - Track 02.mp3', tags: { ...pp, trackNumber: 2 } },
      { path: 'r/CD 2 of 2 - Track 03.mp3', tags: { ...pp, trackNumber: 3 } },
    ])
    expect(filed(plan)).toEqual([
      ['r/CD 1 of 2 - Track 01.mp3', `${group}/Chapter 01.mp3`],
      ['r/CD 1 of 2 - Track 02.mp3', `${group}/Chapter 02.mp3`],
      ['r/CD 2 of 2 - Track 03.mp3', `${group}/Chapter 03.mp3`],
    ])
    expect(plan.leftOut).toEqual([])
  })

  it('does not file a lone declared part as the whole book', () => {
    for (const tags of [
      { ...pp, title: 'Pride and Prejudice', trackNumber: 1 },
      { ...pp, title: 'Pride and Prejudice' },
    ]) {
      const plan = planTagged([{ path: 'r/Part 1 of 2.m4b', tags }])
      expect(filed(plan), JSON.stringify(tags)).toEqual([])
      expect(plan.leftOut, JSON.stringify(tags)).toEqual([
        { path: 'r/Part 1 of 2.m4b', reason: 'chapter-count-mismatch' },
      ])
    }
  })

  it('files a lone chapter label in a tagged file name as its chapter', () => {
    const plan = planTagged([{ path: 'r/Part 1.m4b', tags: { ...pp, title: 'Pride and Prejudice' } }])
    expect(filed(plan)).toEqual([['r/Part 1.m4b', `${group}/Chapter 01.m4b`]])
    expect(plan.leftOut).toEqual([])
  })

  it('does not file a lone tagged file as the whole book beside an undecided file', () => {
    const plan = planTagged([{ path: 'r/audio.m4b', tags: { ...pp, trackNumber: 1 } }, { path: 'r/y.mp3' }])
    expect(filed(plan)).toEqual([])
    expect(plan.leftOut).toEqual([
      { path: 'r/audio.m4b', reason: 'chapter-gap' },
      { path: 'r/y.mp3', reason: 'not-this-book' },
    ])
  })
})
