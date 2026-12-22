Feature: Music library
  Music → Library browses the albums, artists and songs the drive holds, and Music → Saved the
  songs a member liked. A persistent mini player plays the library's songs while the member moves
  around the app.

  @music/library/genre-groups @unit
  Scenario: Music styles roll up to browsing genres while C-Pop stays distinct
    Given AirMeta links the styles on held albums to their parents and fusion genres
    When a member browses the library by genre
    Then C-Pop stays separate from Pop and fusion albums appear under both parents
    And each genre is listed once and styles outside the browsing genres appear under Other

  @music/library/genre-refresh @unit
  Scenario: New genre relationships apply to existing albums without a rescan
    Given a member has browsed their music library
    When AirMeta updates a style’s parents
    Then the next successful refresh moves that style to its new browsing genres
    And a failed refresh keeps the previous relationships available

  @music/library/browse @web
  Scenario: Music → Library browses the drive by album, artist and song
    Given albums by an artist in the library
    When a member opens Music
    Then the Library tab shows the albums as square covers with a count
    And Artists lists each artist, and Songs lists every track, the choice kept in the address

  @music/library/album-plays @web
  Scenario: A held album plays from its page, and a track the drive lacks cannot
    Given an album the library holds all but one track of
    When a member opens its page
    Then it offers Play and Shuffle and shows each held track's quality
    And the track the drive does not hold cannot play

  @music/library/album-edition-changed @api
  Scenario: An album whose track list changes edition keeps its files on the new track list
    Given an album the library holds, filed on the tracks of one edition
    When the album's track list changes to another edition and the library's metadata refresh reaches the album
    Then each held file whose song the new track list has shows on that track, held rather than offered to request
    And only the files whose song the new track list lacks show below it

  @music/library/artist-shows-their-photo @api
  Scenario: Music → Library shows an artist with their own photo, never an album cover
    Given an artist the library holds albums by, whom AirMeta has a photo of
    When the library's metadata refresh has reached the artist and a member lists Artists
    Then the artist shows their photo, and before that the placeholder rather than one of their albums' covers

  @music/library/held-cover-follows-airmeta @unit
  Scenario: A held album keeps the cover AirMeta names for it
    Given an album the library holds
    When the artwork refresh reaches it
    Then it keeps the cover AirMeta names, also for an album AirMeta knows no edition of yet
    And a degraded or failed answer leaves the cover it had, and the refresh tries again the next day

  @music/library/album-records @web
  Scenario: An album's record shows whether the library holds it
    Given album covers on Home, Discover, Library, Saved, an album page's other albums and an artist's discography
    When a member looks at them
    Then an album the library holds shows its record behind the cover, and one asked for shows it faint
    And an album neither held nor asked for shows only its cover, and hovering a card slides its record out

  @music/library/mini-player @web
  Scenario: The mini player stays while the member moves around the app
    Given a member who plays an album from its page
    When they go to another page
    Then the mini player stays at the bottom with the song, and the song keeps playing without reloading
    And next, pause and close work from the bar

  @music/library/liked-songs @web
  Scenario: A liked song is in Music → Saved
    Given a member on an album page
    When they like a track
    Then Saved → Liked songs lists it, and plays it when the drive holds it

  @music/library/liked-songs-are-favorites @unit
  Scenario: A liked song is a favorite in Jellyfin clients, not a playlist
    Given a member who likes a song
    Then the song is their favorite, the same one a Jellyfin client marks
    And a song they mark as a favorite in a Jellyfin client is liked in Music → Saved
    And no playlist is made for the songs they like

  @music/library/covers-from-the-edge @unit
  Scenario: A Cover Art Archive cover loads from AirMeta's edge
    Given an album, song or chart entry whose cover AirMeta names on the Cover Art Archive
    When Airtrove reads it from AirMeta and a member's page shows it
    Then the page loads the cover from AirMeta, which keeps it at Cloudflare's edge, instead of following the archive's redirects
    And a cover on any other site, or an archive address that names no image, loads from where it is

  @music/library/stored-covers-from-the-edge @unit
  Scenario: A cover stored before AirMeta served it loads from the edge after an upgrade
    Given an instance that kept an album's cover as a Cover Art Archive address
    When the instance is upgraded
    Then the library and Jellyfin clients load the same picture from AirMeta
    And a cover on any other site, or an archive address that names no image, stays as it was
    And upgrading again changes nothing

  @music/library/card-artwork-size @unit
  Scenario: A library card asks AirMeta for the size it shows
    Given a held album or artist whose cover AirMeta serves by identity
    When a music library list shows the album, artist or a track
    Then its cover address asks AirMeta for the 400 pixel picture
    And a cover on any other site is left as it is

  @music/library/catalog-artwork @unit
  Scenario: An artist and their releases show artwork from a matched music catalog
    Given AirMeta supplies a portrait and album covers from NetEase, QQ Music, Kugou or Kuwo
    When a listener opens the artist, discography or album
    Then each shows the supplied artwork and keeps its AirMeta identity

  @music/library/refresh-unchanged-artwork @unit
  Scenario: A better cover reaches the library even when every track stays in place
    Given a held album with an old cover link that no longer works
    When the regular metadata refresh receives a replacement cover with the same tracks
    Then the library keeps the new cover on that album
    And an incomplete answer never erases the previous cover

  @music/library/retry-artwork @api
  Scenario: A library picks up late artwork without a manual rescan
    Given a held artist without a photo and an album with a direct Cover Art Archive link
    When a day has passed and background maintenance runs
    Then the library can pick up their new artwork before the normal refresh interval
    And a second run that day leaves the updated artwork alone

  @music/library/stable-artwork @api
  Scenario: A library picture follows AirMeta when its source changes
    Given held albums and artists identified by AirMeta, including old direct links and missing pictures
    When the library refreshes their artwork
    Then verified covers and portraits use the stable AirMeta address on library pages and through Jellyfin
    And a changed picture updates the Jellyfin image tag even if the album or artist id stays the same
    And a temporary outage preserves the last usable picture and missing work is retried without changing tracks
