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

  @music/get/source-track-cdn-name @unit
  Scenario: A source song is filed on its requested song even when its filename is opaque
    Given a single-song download tied to one AirMeta song
    When the source serves the audio with a CDN filename that does not name the song
    Then the single audio file is filed under the matching AirMeta album and track
    And an unexpected second audio file or a non-music format is refused

  @music/get/song-release-filed @unit
  Scenario: A single-song release is filed on its AirMeta track whatever its file is called
    Given a release of one song, downloaded for a song request or for one song of an album
    When its file uploads
    Then the single audio file is filed under the song's AirMeta album, on the song's track
    And a release with more than one audio file, or for a song the album does not list, is refused

  @music/get/song-from-airindex @api
  Scenario: An index added as a Torznab indexer serves songs as file downloads
    Given an index of songs, added on Indexers as a Torznab indexer, that lists each song once per format as a file to download
    When a member's song request is fulfilled
    Then the indexer is searched for the song, the best format the rules want is picked without seeders
    And a download node is given the file's link to download, with no magnet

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

  @music/get/sources-set-up @web
  Scenario: The administrator enables a connected service as a music source
    Given an administrator on Music sources
    When they choose a service already connected at the index
    Then the source is listed with its account, its health, its priority and whether it is on

  @music/get/source-availability @unit
  Scenario: Whether a song can be fetched is checked once for the whole instance
    Given a music source that is on
    When the songs of synced playlists are checked
    Then each song is checked with the source's account and every member sees the same result
    And a source that must be signed in again is skipped, and its row says so

  @music/get/netease-playback @unit
  Scenario: An eligible NetEase song can be fetched and reported as available
    Given the administrator's NetEase account can play a song in full
    When Airtrove fetches that song or checks its availability
    Then Airtrove can get the full track and report it as available

  @music/get/netease-entitlement @unit
  Scenario: A NetEase song may be unavailable even while its source is signed in
    Given NetEase responds without audio for a song
    When Airtrove checks whether the source can fetch it
    Then a signed-in account without access reports the song as unavailable
    And an expired music membership is distinguished from a lost sign-in and network risk control

  @music/get/source-membership-health @unit
  Scenario: An administrator can see when the source's music membership has expired
    Given a music source is signed in with an expired membership
    When the administrator checks its connection or a song check confirms the expiry
    Then the source explains that its membership expired and does not ask for another sign-in

  @music/get/source-refusal-health @unit
  Scenario: An administrator can see when a signed-in music source refuses songs
    Given a music source whose sign-in works
    When the service refuses a song as risk control, such as a service holding it for a human verification check
    Then the source shows the refusal and its reason instead of looking connected, and a connection check keeps it
    And a song the source serves again clears it

  @music/get/playlist-song-from-source @web
  Scenario: Downloading a playlist song uses the music source of its service
    Given a member on a synced NetEase playlist
    When they download one of its songs
    Then the file comes through the NetEase music source
    And without one the member is told the administrator has not set up a music source

  @music/get/airmeta-edition @unit
  Scenario: Browse an individual album edition
    When a member opens a music edition or its track list
    Then the catalog reads the edition from AirMeta by its release identifier

  @music/get/qq-music-source @unit
  Scenario: An administrator can use a QQ Music account from the index
    Given an administrator has connected QQ Music at the index
    When a song request uses its confirmed song MID
    Then only complete audio is accepted and the source shows membership or region refusals

  @music/get/qq-music-source-failure @web
  Scenario: An administrator can see that QQ Music needs a sign-in at the index
    Given QQ Music is disconnected at the index
    When the administrator tries to add a music source
    Then the service shows that it is disconnected and directs the administrator to the index

  @music/get/retired-source-hidden @unit
  Scenario: A music source of a service Airtrove no longer offers is not listed
    Given an administrator connected a source of a service that a later release removed, such as Kugou
    When they open Music sources
    Then the source is not listed and no song is fetched through it

  @music/get/kuwo-music-source @unit
  Scenario: An administrator can use Kuwo Music through the music index
    Given an administrator has connected Kuwo Music at the index
    When a request uses a confirmed Kuwo track ID
    Then only a complete authorized recording can be used

  @music/get/source-account-profile @unit
  Scenario: An administrator can identify the account connected to a music source
    Given an administrator has connected a music source
    When the service supplies an account nickname and avatar at the music index or during a connection check
    Then Music sources shows the nickname and avatar for that account
    And a missing avatar does not prevent sign-in
