Feature: Getting a song
  A member gets a song by requesting its AirMeta song, the way a film is got.
  The request fulfils itself from the indexers, and the song is filed in the library under its
  AirMeta album.

  @music/get/songs/song-requested @unit
  Scenario: A song is got by requesting its AirMeta song
    Given a song AirMeta knows, found by search, on an album page or in a synced playlist
    When a member chooses Request
    Then a request for the song's AirMeta song is made, and the song is liked on their list
    And a song from a connector is never downloaded outside a request

  @music/get/songs/song-from-indexers @unit
  Scenario: A song request is fetched through the indexers like any release
    Given an approved request for a song AirMeta places on an album
    When it is fulfilled
    Then the indexers are searched by the song's artist and title, and a release is matched by the song's title and artists like any release
    And the rules pick among the matching releases by format, and the picked release downloads on a download node
    And the song is filed under its AirMeta album, and its download completes the request
    And a song AirMeta places on no album, or that no indexer lists, waits and is searched again

  @music/get/songs/song-release-of-its-length @unit
  Scenario: A song is fetched only from a release as long as the song
    Given an approved request for a song whose length AirMeta knows
    And an indexer that lists releases of it with their lengths, such as a sped-up DJ version or another singer's cover
    When it is fulfilled
    Then a release whose length is further from the song's than filing allows is turned down as another version
    And a release that gives no length is judged as before

  @music/get/songs/compilation-placeholder-artist @unit
  Scenario: A song from a compilation is found without its placeholder artist
    Given a song request whose only artist is a compilation placeholder, such as Various Artists or 群星
    When the indexers are searched for it
    Then the search asks for the song's title without the placeholder
    And a release naming the song's title with its real performer is accepted

  @music/get/songs/placeholder-artist @unit
  Scenario: A song credited to a placeholder artist is searched by its title
    Given a song whose only artist is a placeholder, such as [unknown] or [anonymous]
    When the indexers are searched for it
    Then the search asks for the song's title without the placeholder
    And a release naming the song's title with its real performer is accepted

  @music/get/songs/song-filed-from-an-indexer @e2e
  Scenario: A song a member gets from a music indexer is downloaded and filed on its album
    Given a music indexer that serves songs as files and a download node with storage
    When a member gets one song of an album
    Then the node downloads the file the indexer serves, already tagged
    And it is filed on the album as that song's track, which then shows as held

  @music/get/songs/song-release-search @web
  Scenario: An administrator searches the indexers by hand for a song, as for any title
    Given an administrator on a song's page, or on a song request that is waiting
    When they search releases by hand
    Then the indexers are searched by the song's artist and title, and the releases are shown as for a film, a book or an album
    And a release they download is filed on the song, and completes the request it was picked for

  @music/get/songs/no-song-device-download @web
  Scenario: A song has no download of its own, apart from the release search
    Given a member on a playlist, a song's page or an album
    When they look for a way to download a song to their device
    Then there is none apart from the release search an administrator runs, as for a film or a book
