Feature: Filing music downloads
  What a music request downloads is filed in the library under its AirMeta album, on the track it
  matches, and other files are left out.

  @music/get/filing/album-filed @unit
  Scenario: A downloaded album is filed in the library on its AirMeta tracks
    Given a member asked for an album and the request is approved
    When its release downloads
    Then its audio files are filed under the artist and the album with its year, each placed on its AirMeta track, and other files are left out
    And the album, its artist and its songs are listed in Music → Library and play from the storage
    And the request is completed

  @music/get/filing/album-edition-filed @unit
  Scenario: A deluxe or edition release files the album's tracks and leaves extra discs out
    Given an album whose standard tracks are listed in the catalog
    When a release with edition or format notes in its folder name downloads with per-disc folders and bonus tracks
    Then each file matching one of the album's tracks is filed under the album
    And bonus tracks, extra discs and non-audio files are left out rather than failing the upload
    And a download whose files do not match the album is still refused

  @music/get/filing/album-format-disc-folders @unit
  Scenario: A release with a format folder and a roman-numeral disc folder is read by its release folder
    Given an album whose standard tracks are listed in the catalog
    When a release downloads whose untagged tracks sit in a disc folder such as CD I or CD1 under a format folder such as 320, MP3, FLAC or 24bit
    Then each file matching one of the album's tracks is filed under the album, as when the disc folder sits right under the release folder
    And the tracks of a disc the album does not have, such as CD II of a bonus disc, are left out
    And a folder that is neither a disc nor a format folder is still read as the album's folder, so a release that names another album is still refused

  @music/get/filing/album-filed-by-tags @unit
  Scenario: An album whose files carry tags is filed by its tags, whatever its folders are called
    Given an album whose tracks are listed in the catalog
    When a release downloads whose audio files carry album, artist, disc, track and title tags, in folders that name neither the album nor the artist
    Then each file is placed on the track its tags name
    And a file whose duration is far from its track's is left out with that reason
    And a file without tags is identified by its names as before

  @music/get/filing/album-track-claimed-twice @unit
  Scenario: Two files claiming one track leave out only what cannot be told apart
    Given an album whose tracks are listed in the catalog
    When a release downloads in which two files claim the same track, such as one whose title tag names another track
    Then a file whose duration is far from that track, or whose own track number names another track, is left out and the other is filed on it
    And two files that cannot be told apart are both left out
    And every other track of the release is still filed

  @music/get/filing/album-filed-with-title-credits @unit
  Scenario: An album track whose name carries a guest credit or a remaster suffix is filed on its track
    Given an album whose tracks are listed in the catalog
    When a release downloads whose file names or title tags add a feat. credit or a dash remaster suffix to a track's title
    Then each such file is placed on its track under the album
    And a live take or a remix of a track is still left out

  @music/get/filing/track-by-number-only @unit
  Scenario: Automatic filing requires evidence of the recording beyond a track number
    Given an album in the library whose tracks are known
    When an audio file named after another song is filed into it
    Then a conflicting song, artist or version is left out of the album
    And a bare number such as 03.flac or Track 03.mp3 cannot identify a recording on its own
    And the album folder and track number alone never authorize an upload

  @music/get/filing/track-credits @unit
  Scenario: A song on a shared bill keeps its credited recording
    Given a track with a known lead artist and a catalog spelling
    When the file names the lead and a guest at the matching disc and track number
    Then the library accepts the song under its catalog title
    And a conflicting lead, position or remix stays unmatched

  @music/get/filing/song-release-filed @unit
  Scenario: A single-song release is filed on its AirMeta track whatever its file is called
    Given a release of one song, downloaded for a song request or for one song of an album
    When its file uploads
    Then the single audio file is filed under the song's AirMeta album, on the song's track
    And a release with more than one audio file, or for a song the album does not list, is refused
