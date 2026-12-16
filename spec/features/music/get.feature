Feature: Getting music
  A member gets an album or a song by requesting its AirMeta album or song, the way a film is got.
  The request fulfils itself from the indexers and from the music sources, music service accounts
  the administrator signs in once, and what downloads is filed in the library under its AirMeta
  album.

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
  Scenario: A member can try again when an album's track list is temporarily unavailable
    Given the catalog can identify an album but cannot yet supply its track list
    When a member requests the album
    Then the member is told when to try again
    And the request succeeds once the catalog can supply the tracks

  @music/get/album-request-retry-message @web
  Scenario: A member sees the retry message in their language
    When a member requests an album and its details are temporarily unavailable
    Then the album page asks them to try again in their language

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

  @music/get/song-from-source @unit
  Scenario: A song request is fetched from the music sources
    Given an approved request for a song
    When it is fulfilled
    Then AirMeta is asked which song ids each music service is confirmed to hold for the AirMeta song, and no music service is searched by text
    And the music sources that are on are tried in their order, and the first confirmed song a source serves in full is downloaded
    And a song a synced playlist already holds is downloaded by its stored id, under its own name
    And the song is filed under its AirMeta album, and its download completes the request
    And a song the library holds completes the request at once, and one with no confirmed id in any source, or that AirMeta cannot answer for, waits and is asked again
    And if a source temporarily refuses the song for risk control or rate limiting and no other source serves it, the request is due to search again in 30 minutes without marking the song as having no release
    And a member's own connected account is never used to fetch audio

  @music/get/source-track-cdn-name @unit
  Scenario: A source song is filed on its requested song even when its filename is opaque
    Given a single-song download tied to one AirMeta song
    When the source serves the audio with a CDN filename that does not name the song
    Then the single audio file is filed under the matching AirMeta album and track
    And an unexpected second audio file or a non-music format is refused

  @music/get/album-from-source @unit
  Scenario: An album no indexer has is fetched song by song from the music sources
    Given an approved request for an album that no indexer lists
    When it is fulfilled
    Then each song of the album the library does not hold is fetched from the music sources, a few at a time
    And the request is completed once the library holds every song of the album

  @music/get/sources-set-up @web
  Scenario: The administrator signs in a music service as the instance's music source
    Given an administrator on the music sources next to the indexers
    When they add NetEase Cloud Music and sign in to its paid account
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
    When the service refuses a song as risk control, such as Kugou holding it for a human verification check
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

  @music/get/configured-source-fallback @unit
  Scenario: A request can be filled from any configured music source
    Given a member without a music service account and an administrator who has connected a music source
    When the member requests a recording the source is confirmed by AirMeta to hold
    Then the full song is filed under its requested album and recording
    And an edition confirmed for the requested album is tried first within each source
    And an unconfirmed recording is never looked up by title
    And disabled, expired, unavailable and preview-only sources are skipped in priority order
    And an expired source tells the administrator to sign in again
    And a downloader task contains no music service credentials

  @music/get/qq-music-source @unit
  Scenario: An administrator can connect their QQ Music account
    Given an administrator with a QQ Music account linked to WeChat
    When they confirm the QQ Music sign-in from Music sources
    Then the account is listed as connected, and an expired session requires sign-in again
    And a song request can use the confirmed QQ Music song MID when the source serves its complete audio file
    And the song file is asked for with the account's session, so a session QQ Music rejects for playback requires sign-in again
    And a preview or a file of a different song is refused
    And a song QQ Music refuses the signed-in account is recorded as needing a membership when it is paid, and as refused to the server's region when it is free
    And the source states a membership or region refusal until the next sign-in or proxy change, the region refusal taking precedence
    And the administrator can send the source's requests to QQ Music through an HTTP or SOCKS5 proxy in mainland China, kept sealed and shown without its password, while the song file is fetched directly

  @music/get/qq-music-source-failure @web
  Scenario: The administrator sees when QQ Music could not finish an approved sign-in
    Given an administrator has confirmed the QQ Music sign-in in WeChat
    When QQ Music returns no usable account session
    Then the music source dialog shows that sign-in failed and lets the administrator generate a new code

  @music/get/kugou-music-source @unit
  Scenario: An administrator can connect their Kugou Music account
    Given an administrator with a Kugou Music account linked to WeChat
    When they confirm the Kugou Music sign-in from Music sources
    Then the account can be used to request the complete file for a confirmed Kugou file hash
    And the request carries the device id that Kugou's web player sends with a song request
    And a preview or an upstream refusal is skipped

  @music/get/kuwo-music-source @unit
  Scenario: An administrator can connect their Kuwo Music account
    Given an administrator with a Kuwo Music account linked to WeChat
    When they confirm the Kuwo Music sign-in from Music sources
    Then the account can be used to request the complete file for a confirmed Kuwo track ID
    And a truncated file is skipped

  @music/get/source-account-profile @unit
  Scenario: An administrator can identify the account connected to a music source
    Given an administrator has connected a music source
    When the service supplies an account nickname and avatar at sign-in or during a connection check
    Then Music sources shows the nickname and avatar for that account
    And a missing avatar does not prevent sign-in

  @music/get/album-sources-in-order @unit
  Scenario: The music sources fill only the album tracks the indexers did not supply
    Given a requested album and several configured music sources
    When an indexer has an accepted release for that album
    Then no duplicate song downloads are started
    When the library still lacks tracks after trying the indexers
    Then each missing recording can come from a different music source
