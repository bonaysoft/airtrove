Feature: Getting an album
  A member gets an album by requesting its AirMeta album, the way a film is got.
  The request fulfils itself from the indexers, and what downloads is filed in the library under its
  AirMeta album.

  @music/get/albums/album-plays-once-downloaded @e2e
  Scenario: A member gets an album, and it plays from the library once it downloads
    Given an instance with a download node, a storage and an indexer that lists the album
    When a member chooses Request on the album page
    Then the request is fulfilled on its own, and the album's track is filed in the storage
    And the album page plays it in the mini player, which keeps playing on another page

  @music/get/albums/request-shown-to-everyone @web
  Scenario: An album the drive does not hold offers Request, then shows how far it has come
    Given an album the library does not hold
    When a member opens its page and chooses Request
    Then the album is requested, and its page says how far the request has come, to every member

  @music/get/albums/album-request-retry @api
  Scenario: An album whose track list is temporarily unavailable is described once it is available
    Given the catalog can identify an album but cannot yet supply its track list
    When a member requests the album
    Then the request is accepted at once
    And the album is described, and the request goes on, once the catalog can supply the tracks

  @music/get/albums/album-song-by-song @unit
  Scenario: An album no indexer lists whole is fetched song by song through the indexers
    Given an approved request for an album that no indexer lists as one release
    When it is fulfilled
    Then each song of the album the library does not hold, and that is not already downloading, is searched for and fetched like a song request, a few at a time
    And a song no indexer lists does not hold up the rest
    And the request is completed once the library holds every song of the album

  @music/get/albums/album-song-held-by-any-id @unit
  Scenario: A song the library holds under another of its catalog identifiers is not fetched again
    Given an approved request for an album whose songs are all in the library
    And the catalog has since merged one of them, so that the library knows it by two identifiers
    When the request is fulfilled
    Then no song is downloaded again
    And the request is completed, even when a track left from an earlier edition of the album has no file

  @music/get/albums/album-not-taken-from-one-song @unit
  Scenario: A release of one song is never taken for its album
    Given an approved request for an album, and an indexer that lists one of its songs under the album's name
    When it is fulfilled
    Then that song's release is not chosen as the album
    And the album is fetched song by song, as when no indexer lists it whole

  @music/get/albums/airmeta-edition @unit
  Scenario: Browse an individual album edition
    When a member opens a music edition or its track list
    Then the catalog reads the edition from AirMeta by its release identifier
