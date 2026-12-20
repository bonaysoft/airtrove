Feature: Synced playlists
  A music connector such as NetEase Cloud Music brings in the member's playlists. A song can be
  requested by its original track id and is filed in the library under its AirMeta album.

  @music/playlists/synced @web
  Scenario: Playlists synced from NetEase are in Mine → Playlists
    Given a member whose NetEase playlists are synced
    When they open Playlists
    Then each playlist is listed with its song count and owner, and opens its tracks
    And it says which platform it comes from and when it last synced

  @music/playlists/platform-cover @unit
  Scenario: A synced playlist shows the cover its platform gives it
    Given a member's playlist synced from a music platform that gives it a cover
    When they open Playlists
    Then the playlist shows that cover rather than a mosaic of its songs, as Jellyfin clients do
    And when the platform changes the cover, the next sync shows the new one

  @music/playlists/linked-by-public-profile @unit
  Scenario: A member links a music service by their public profile, never by signing in
    Given a member who wants their NetEase playlists
    When they link their NetEase profile
    Then the profile is kept with its name and picture and no credentials, and its public playlists sync

  @music/playlists/public-sync @api
  Scenario: Public playlists sync straight from their platform
    Given a member who linked their NetEase profile by link, id or nickname
    When its playlists sync
    Then the playlists and their songs keep NetEase's ids, and a profile that no longer exists is reported

  @music/playlists/request-by-synced-id @unit
  Scenario: A synced playlist song is requested and downloaded by the id it was synced with
    Given a member's synced NetEase playlist whose songs AirMeta may or may not know yet
    When the member requests the playlist, or one of its songs
    Then every song the library does not hold is requested, none skipped for not being known to AirMeta
    And each request starts its search at once, and is fetched through the indexers like any song request, under the AirMeta song its synced track is identified as

  @music/playlists/filed-when-known @unit
  Scenario: A playlist song AirMeta does not know yet is fetched once AirMeta knows it
    Given a playlist song requested while AirMeta answers "not known yet"
    Then its search waits and is tried again at AirMeta's Retry-After
    And once AirMeta answers, it is fetched through the indexers and filed under its AirMeta album

  @music/playlists/held @unit
  Scenario: A playlist shows which songs the library holds
    When a member opens a synced playlist
    Then each song is shown as held, requested, downloading or missing, never as "not matched"

  @music/playlists/one-song @unit
  Scenario: A synced song is the AirMeta song once AirMeta knows it
    Given a member's synced playlist with a song AirMeta has identified
    When the playlist is read on the web, in a Jellyfin client, or synced again
    Then its entry is that AirMeta song, with the same song page, held state, requests and plays as the song reached any other way
    And syncing the playlist again lands on that song without asking AirMeta again, and adds no second copy of it

  @music/playlists/kept-on-upgrade @unit
  Scenario: Playlists synced before the upgrade keep their songs
    Given playlists synced and songs identified before this version
    When the instance upgrades
    Then every playlist keeps its songs in their order, and each song keeps its held state, its requests and its favorite mark

  @music/playlists/in-jellyfin @unit
  Scenario: A synced playlist plays in Jellyfin clients the songs the library holds
    Given a member's synced playlist, some of whose songs the library holds
    When a Jellyfin client lists the playlist's items
    Then each held song is listed in the playlist's order as the library's song, with its file, and plays
    And a song the library does not hold yet is left out, and appears once it is filed

  @music/playlists/request-button @web
  Scenario: A playlist offers one Request while it has songs to request
    Given a playlist with songs the library is missing
    When the member presses Request on the playlist
    Then they are told how many songs were requested, and how many are left for another press
    And a playlist with nothing to request offers no Request

  @music/playlists/song-filed @unit
  Scenario: A downloaded playlist song is filed on its AirMeta album
    Given a playlist song MusicBrainz does not hold
    When a release of it downloads, for a request or from the release search
    Then it is filed under its AirMeta album, on its disc and place, and plays from Music → Library

  @music/playlists/identity-stable @unit
  Scenario: Nothing moves when MusicBrainz later holds a song
    Given a song filed, requested and on a playlist under its AirMeta id while MusicBrainz lacked it
    When AirMeta later attaches a MusicBrainz recording to it, or merges it with another id
    Then its file, its request, its playlist entry and its plays stay where they are, under the same page

  @music/playlists/held-under-alias @unit
  Scenario: A playlist song whose file is filed under another of its AirMeta ids is held
    Given a playlist song, and its file filed by a library scan under another id that AirMeta answers as the same song
    When the scan files it there, or the member requests the playlist
    Then the playlist entry, its requests and its plays join the song that holds the file
    And the song is shown held on the web and listed in Jellyfin clients, with no second download

  @music/playlists/request-again @unit
  Scenario: A playlist song the library no longer holds can be requested again
    Given a playlist song whose earlier request completed, which the library no longer holds
    When the member requests the playlist
    Then the song is requested again

  @music/playlists/request-with-original @unit
  Scenario: A playlist request retains the service's original track
    Given a synced public playlist with a NetEase track identified as an AirMeta song
    When the member requests the song, or the playlist it is on
    Then the request retains the original track and uses the same approval, quota and deduplication as a song request
    And a local download still uses the original NetEase ID
