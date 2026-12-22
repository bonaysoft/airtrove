Feature: Library
  The library is what the drive holds: one catalog every member browses under Library and every
  Jellyfin client plays. Downloads and storage scans file works into it, and a work leaves it
  when its files are gone.

  @library/lists-drive @api
  Scenario: Members list every film and series the drive holds
    Given films and series indexed in an enabled storage
    When a member lists the library
    Then each title appears once, newest addition first, with its title, poster, rating and genres
    And titles held only by a disabled storage are not listed

  @library/kind-filter @web
  Scenario: The Library tab filters the drive's titles by kind
    Given a library with films, series and anime
    When a member opens Films & Series
    Then the Library tab lists every title with a count
    And choosing Films, Series or Anime lists only that kind, and the choice is kept in the address

  @library/anime-apart @unit
  Scenario: Anime is animation, apart from films and series
    Given titles whose genres include Animation in any language
    When the library is filtered by kind
    Then they are listed under Anime and not under Films or Series

  @library/empty-opens-discover @web
  Scenario: An empty library opens Discover instead
    Given the drive holds no films or series, no music, or no books
    When a member opens Films & Series, Music or Books
    Then they are taken to its Discover tab

  @library/music-and-books-without-tmdb @api
  Scenario: Music and books are listed without TMDB set up
    Given an instance with no TMDB source
    When a member lists the music or books library
    Then they get an empty list, not an error

  @library/archived-media-indexed @api
  Scenario: A finished download enters the library at once
    Given a film download and a season-pack download that finished and were stored
    When the library is asked for the film, or for an episode of the season
    Then it answers with the storage, the file and its quality

  @library/anime-absolute-number @unit
  Scenario: An anime episode numbered from the start of the series enters the library at its season and episode
    Given an anime episode, downloaded or found by a storage scan, whose file name gives only its number from the start of the series, such as "One Piece - 1100"
    When the file is added to the library
    Then it is placed at the season and episode that aired on the day that number aired
    And a downloaded file that cannot be placed is filed without an episode number
    And a scanned file that cannot be placed stays unidentified with the series title and the number its name gives
    And a film whose title ends in a number is still filed as that film

  @library/anime-other-titles @unit
  Scenario: A scanned anime file named by another of its titles is identified
    Given a storage holds an anime episode named by the romaji title, or another title the anime is known by, that the catalog does not show
    When an administrator scans
    Then it is filed as that anime's episode
    And a name that equals none of the titles stays unidentified

  @library/scan-finds-files @api
  Scenario: A storage scan files the media already in a storage
    Given a storage holds films, series, music and books under its own root that Airtrove did not download
    When an administrator scans that storage
    Then each kind is recognized from its files and filed in the library, while a file outside the storage's root is not filed
    And the films it identifies are in Films › Library and in Jellyfin clients, and play from there

  @library/scan-incremental @unit
  Scenario: A regular scan recognizes only files that need another look
    Given a storage with files identified by a previous scan
    When an administrator scans it again
    Then a file whose version, location and recognition rules still match stays in the library without another lookup
    And a changed file, a file without a reliable version or a file still awaiting identification is checked again
    And a full scan checks every media file again

  @library/scan-changes @unit
  Scenario: A drive reports changes since the last successful scan
    Given the drive can report changes and the library knows its media folders
    When the drive reports a new file inside the library and another outside it
    Then the scan checks the new library file without listing the folders again
    And the scan saves its place in the change log only after processing the files
    And a missing file, a moved folder or an unusable change log requires a complete listing before removal

  @library/scan-progress @web
  Scenario: An administrator sees what each storage scan has processed
    Given a storage scan whose total file count is not known
    When the administrator views the storage
    Then the storage shows elapsed time, processed files and outcomes, including files skipped unchanged
    And it shows the folder and pending directories when reported, without guessing a completion percentage

  @library/scan-cancel @unit
  Scenario: An administrator can stop a scan before it removes missing files
    Given a scan is already queued or running for a storage
    When an administrator starts another scan of that storage
    Then the same scan is returned with its progress
    And stopping it keeps every existing file and every file already added

  @library/scan-removes-gone-files @unit
  Scenario: A file a storage no longer returns leaves the library
    Given a library that holds files of a storage, and a scan of it that no longer returns them
    When an administrator scans that storage
    Then each file the storage no longer returns leaves the library, and the scan tells the administrators how many it removed

  @library/scan-removes-after-a-full-listing @unit
  Scenario: A scan removes nothing until it has read the whole storage
    Given a storage whose listing fails, that could not read a file it holds this time, or that has not finished listing
    When an administrator scans that storage
    Then the library keeps every file it held

  @library/scan-keeps-filed-files @unit
  Scenario: A scan leaves a filed file filed when it can no longer identify it
    Given a file the library holds, which the storage still returns
    When a scan can no longer identify the file, because the recognition rules or the catalog's names for its work have changed
    Then the file stays filed with its work and keeps playing
    And the scan lists the file among those it could not identify, for an administrator to review
    And only a file the storage no longer returns leaves the library

  @library/scan-degraded-album-search @unit
  Scenario: A full scan refreshes a held track from an album search answered degraded while it lists the album
    Given a track the library holds, which the storage still returns
    When a full scan searches its album and the catalog answers degraded, listing the album
    Then the track is filed again and counted as updated
    And an album search answered degraded that lists no album leaves the track as it was and counts the file as failed

  @library/scan-duplicate-paths @api
  Scenario: A repeated file path does not prevent the scan from reconciling the library
    Given a storage listing with different remote files at the same path
    When an administrator scans the storage
    Then the scan keeps the file with the smallest remote identifier at that path and logs the others
    And the scan completes and removes files the storage no longer returns

  @library/scan-one-click @e2e
  Scenario: Scanning a storage starts in one click and files every media kind under its root
    Given a storage with a root folder holding a film, a series episode, an album, a book, an unidentified video and a file outside that root
    When an administrator clicks Scan on the storage card
    Then the scan starts without asking for a folder or kind and shows its counts and unidentified link on the card
    And each kind under the storage root enters the library while the file outside it does not

  @library/scan-keeps-unidentified @unit
  Scenario: A scan keeps each media file it could not identify
    Given a storage with media the catalog knows, media it does not, and a non-media file
    When an administrator scans the storage
    Then the scan counts the unidentified file and keeps it with its detected kind, the title its name gives, whether a likely match exists, and what the storage reports about it
    And a later scan does not offer it again once it was skipped
    And a successful complete listing clears missing paths from the pending list, while a partial listing keeps them
    And a manual match stays in place while the storage confirms that the file version and size are unchanged

  @library/scan-music-and-books @unit
  Scenario: A scan identifies albums and books by their folder and file names
    Given a storage with albums laid out as "Artist/Album/track" or "Artist - Album (Year)/track", and books named "Title - Author", by title alone, or with an ISBN
    When an administrator scans the storage
    Then an album is filed when the catalog has one of that title by that artist, whether the two are written in simplified or traditional Chinese, and each track takes its place on it
    And an official album takes precedence over a promotional or bootleg edition with the same credited artist and year
    And recordings at the same position on different editions stay separate
    And the scan accepts the names the catalog supplies for a work and its creators, including aliases
    And a book is filed by its ISBN or by its title and author in either order
    And the scan identifies "George Orwell/1984.m4b" and "George Orwell/Animal Farm.m4b" as separate books by George Orwell
    And chapters such as "Dune/01.mp3" and "Dune/02.mp3" stay together
    And a file its names do not settle is kept unidentified with the title and artist or author they give

  @library/scan-album-by-catalog-names @unit
  Scenario: A scan files an album the folder names by another name of the artist or the album
    Given an album folder that credits the artist by one of the artist's other names, such as "Jay Chou/范特西" for the catalog's 周杰倫, or names the album by one of its aliases
    When an administrator scans the storage and the folder's names find no album
    Then the scan finds the artist the credited name belongs to and searches only that artist's albums, by title or alias
    And the folder is filed on the album whose title or alias matches it
    And a folder whose title matches neither a title nor an alias of that artist's albums stays unidentified

  @library/scan-album-folder-title-variants @unit
  Scenario: A scan files an album whose folder writes the title differently from the catalog
    Given an album folder whose title differs from the title of one of the credited artist's albums only by edition words such as "同名专辑" or "新歌+精选", a number written in digits or in Chinese, spaces and punctuation, "and" for "&", or 妳 for 你
    When an administrator scans the storage and the folder's title matches no album of that artist exactly
    Then the folder is filed on that album
    And a folder that names another album of the same artist, such as its live album, stays unidentified
    And a folder whose title could be either of two of the artist's albums stays unidentified

  @library/standalone-recording @api
  Scenario: A song can enter the library without making an album available
    Given a stored song whose album cannot be confirmed
    When its recording is uniquely identified by ISRC or by title, artists and duration
    Then the song can be listed and played with its original album label
    And it does not supply a track to any album or complete an album request
    And an ambiguous recording remains available for manual matching

  @library/retry-unidentified @unit
  Scenario: A file a scan could not place for want of an answer is tried again on its own
    Given the catalog could not answer during a scan and the scan counted the file as a failure
    When the library's background repair runs
    Then a confirmed match is filed automatically
    And a file still waiting for a catalog response stays in the retry queue and out of the manual matching list and its counts
    And a successful lookup that finds no reliable match puts the file on the manual matching list
    And repairing one standalone audiobook does not file another book in the same author folder

  @library/join-moved-songs @unit
  Scenario: Repairing the library joins a song an earlier scan left without its file
    Given an earlier scan moved a song's file to another id that AirMeta answers as the same song
    When an administrator runs the library repair
    Then the song left without its file joins the song that holds it, with its playlist entries, requests, favorites and plays
    And an unheld standalone recording of the same song joins the held album track, while a held standalone stays apart
    And a song AirMeta answers as a different song is left where it is

  @library/match-folder @unit
  Scenario: Matching one track of an album matches its folder
    Given a scan left the tracks of an album, or the parts of an audiobook, unidentified
    When the administrator matches one of them to an album or a book
    Then the other unidentified tracks or chapters of that work join it in the library
    And matching a standalone audiobook leaves other books untouched, even on the same shelf or in the same author folder

  @library/match-unidentified @api
  Scenario: Matching an unidentified file files it in the library
    Given a scan left two video files it could not identify
    When the administrator matches one to a film among the system's guesses, and skips the other
    Then the matched file joins the library and plays as that film in Jellyfin clients
    And neither file is offered again by the next scan

  @library/match-workspace @web
  Scenario: Unidentified files are matched one after another against the system's guesses
    Given unidentified files from a scan
    When an administrator opens the match workspace
    Then the files are listed, those with a guess marked, and the selected file's guesses show with poster and reason
    And matching or skipping a file removes it from the list and selects the next one

  @library/file-removed @api
  Scenario: A work whose files are gone leaves the library
    Given the library holds a film a member saved
    When the film's only file is removed
    Then the film is no longer in Films › Library or in Jellyfin clients
    And it stays on the member's Saved list as a work the library does not hold

  @library/sweep-reaches-every-work @unit
  Scenario: The sweep of works nothing needs reaches them however many kept works come first
    Given more works that members keep than one sweep reads, all older than a work nothing needs
    When the sweep runs as many times as it takes to pass them
    Then the work nothing needs is removed, and no kept work is
