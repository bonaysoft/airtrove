Feature: Getting music
  A member gets an album or a song by requesting its AirMeta album or song, the way a film is got.
  The request fulfils itself from the indexers, as a film's does, and what downloads is filed in the library under its
  AirMeta album.

  @music/get/album-plays-once-downloaded @e2e
  Scenario: A member gets an album, and it plays from the library once it downloads
    Given an instance with a download node, a storage and an indexer that lists the album
    When a member chooses Request on the album page
    Then the request is fulfilled on its own, and the album's track is filed in the storage
    And the album page plays it in the mini player, which keeps playing on another page

  @music/get/request-shown-to-everyone @web
  Scenario: An album the drive does not hold offers Request, then shows how far it has come
    Given an album the library does not hold
    When a member opens its page and chooses Request
    Then the album is requested, and its page says how far the request has come, to every member

  @music/get/album-request-retry @api
  Scenario: An album whose track list is temporarily unavailable is described once it is available
    Given the catalog can identify an album but cannot yet supply its track list
    When a member requests the album
    Then the request is accepted at once
    And the album is described, and the request goes on, once the catalog can supply the tracks

  @music/get/album-filed @unit
  Scenario: A downloaded album is filed in the library on its AirMeta tracks
    Given a member asked for an album and the request is approved
    When its release downloads
    Then its audio files are filed under the artist and the album with its year, each placed on its AirMeta track, and other files are left out
    And the album, its artist and its songs are listed in Music → Library and play from the storage
    And the request is completed

  @music/get/album-edition-filed @unit
  Scenario: A deluxe or edition release files the album's tracks and leaves extra discs out
    Given an album whose standard tracks are listed in the catalog
    When a release with edition or format notes in its folder name downloads with per-disc folders and bonus tracks
    Then each file matching one of the album's tracks is filed under the album
    And bonus tracks, extra discs and non-audio files are left out rather than failing the upload
    And a download whose files do not match the album is still refused

  @music/get/album-format-disc-folders @unit
  Scenario: A release with a format folder and a roman-numeral disc folder is read by its release folder
    Given an album whose standard tracks are listed in the catalog
    When a release downloads whose untagged tracks sit in a disc folder such as CD I or CD1 under a format folder such as 320, MP3, FLAC or 24bit
    Then each file matching one of the album's tracks is filed under the album, as when the disc folder sits right under the release folder
    And the tracks of a disc the album does not have, such as CD II of a bonus disc, are left out
    And a folder that is neither a disc nor a format folder is still read as the album's folder, so a release that names another album is still refused

  @music/get/album-filed-by-tags @unit
  Scenario: An album whose files carry tags is filed by its tags, whatever its folders are called
    Given an album whose tracks are listed in the catalog
    When a release downloads whose audio files carry album, artist, disc, track and title tags, in folders that name neither the album nor the artist
    Then each file is placed on the track its tags name
    And a file whose duration is far from its track's is left out with that reason
    And a file without tags is identified by its names as before

  @music/get/album-track-claimed-twice @unit
  Scenario: Two files claiming one track leave out only what cannot be told apart
    Given an album whose tracks are listed in the catalog
    When a release downloads in which two files claim the same track, such as one whose title tag names another track
    Then a file whose duration is far from that track, or whose own track number names another track, is left out and the other is filed on it
    And two files that cannot be told apart are both left out
    And every other track of the release is still filed

  @music/get/album-filed-with-title-credits @unit
  Scenario: An album track whose name carries a guest credit or a remaster suffix is filed on its track
    Given an album whose tracks are listed in the catalog
    When a release downloads whose file names or title tags add a feat. credit or a dash remaster suffix to a track's title
    Then each such file is placed on its track under the album
    And a live take or a remix of a track is still left out

  @music/get/track-by-number-only @unit
  Scenario: Automatic filing requires evidence of the recording beyond a track number
    Given an album in the library whose tracks are known
    When an audio file named after another song is filed into it
    Then a conflicting song, artist or version is left out of the album
    And a bare number such as 03.flac or Track 03.mp3 cannot identify a recording on its own
    And the album folder and track number alone never authorize an upload

  @music/get/track-credits @unit
  Scenario: A song on a shared bill keeps its credited recording
    Given a track with a known lead artist and a catalog spelling
    When the file names the lead and a guest at the matching disc and track number
    Then the library accepts the song under its catalog title
    And a conflicting lead, position or remix stays unmatched

  @music/get/song-requested @unit
  Scenario: A song is got by requesting its AirMeta song
    Given a song AirMeta knows, found by search, on an album page or in a synced playlist
    When a member chooses Request
    Then a request for the song's AirMeta song is made, and the song is liked on their list
    And a song from a connector is never downloaded outside a request

  @music/get/song-from-indexers @unit
  Scenario: A song request is fetched through the indexers like any release
    Given an approved request for a song AirMeta places on an album
    When it is fulfilled
    Then the indexers are searched by the song's artist and title, and a release is matched by the song's title and artists like any release
    And the rules pick among the matching releases by format, and the picked release downloads on a download node
    And the song is filed under its AirMeta album, and its download completes the request
    And a song AirMeta places on no album, or that no indexer lists, waits and is searched again

  @music/get/song-release-of-its-length @unit
  Scenario: A song is fetched only from a release as long as the song
    Given an approved request for a song whose length AirMeta knows
    And an indexer that lists releases of it with their lengths, such as a sped-up DJ version or another singer's cover
    When it is fulfilled
    Then a release whose length is further from the song's than filing allows is turned down as another version
    And a release that gives no length is judged as before

  @music/get/song-release-filed @unit
  Scenario: A single-song release is filed on its AirMeta track whatever its file is called
    Given a release of one song, downloaded for a song request or for one song of an album
    When its file uploads
    Then the single audio file is filed under the song's AirMeta album, on the song's track
    And a release with more than one audio file, or for a song the album does not list, is refused

  @music/get/song-filed-from-an-indexer @e2e
  Scenario: A song a member gets from a music indexer is downloaded and filed on its album
    Given a music indexer that serves songs as files and a download node with storage
    When a member gets one song of an album
    Then the node downloads the file the indexer serves, already tagged
    And it is filed on the album as that song's track, which then shows as held

  @music/get/album-song-by-song @unit
  Scenario: An album no indexer lists whole is fetched song by song through the indexers
    Given an approved request for an album that no indexer lists as one release
    When it is fulfilled
    Then each song of the album the library does not hold, and that is not already downloading, is searched for and fetched like a song request, a few at a time
    And a song no indexer lists does not hold up the rest
    And the request is completed once the library holds every song of the album

  @music/get/album-not-taken-from-one-song @unit
  Scenario: A release of one song is never taken for its album
    Given an approved request for an album, and an indexer that lists one of its songs under the album's name
    When it is fulfilled
    Then that song's release is not chosen as the album
    And the album is fetched song by song, as when no indexer lists it whole

  @music/get/song-release-search @web
  Scenario: An administrator searches the indexers by hand for a song, as for any title
    Given an administrator on a song's page, or on a song request that is waiting
    When they search releases by hand
    Then the indexers are searched by the song's artist and title, and the releases are shown as for a film, a book or an album
    And a release they download is filed on the song, and completes the request it was picked for

  @music/get/no-song-device-download @web
  Scenario: A song has no download of its own, apart from the release search
    Given a member on a playlist, a song's page or an album
    When they look for a way to download a song to their device
    Then there is none apart from the release search an administrator runs, as for a film or a book

  @music/get/airmeta-edition @unit
  Scenario: Browse an individual album edition
    When a member opens a music edition or its track list
    Then the catalog reads the edition from AirMeta by its release identifier

  @music/get/compilation-placeholder-artist @unit
  Scenario: A song from a compilation is found without its placeholder artist
    Given a song request whose only artist is a compilation placeholder, such as Various Artists or 群星
    When the indexers are searched for it
    Then the search asks for the song's title without the placeholder
    And a release naming the song's title with its real performer is accepted
