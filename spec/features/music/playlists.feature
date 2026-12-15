Feature: Synced playlists
  A music connector such as NetEase Cloud Music only brings in the member's playlists. Each song is
  identified by its AirMeta song, whether or not MusicBrainz holds it, and can be requested and filed
  in the library.

  @music/playlists/synced @web
  Scenario: Playlists synced from NetEase are in Mine → Playlists
    Given a member whose NetEase playlists are synced
    When they open Playlists
    Then each playlist is listed with its song count and owner, and opens its tracks
    And it says which platform it comes from and when it last synced

  @music/playlists/linked-by-public-profile @unit
  Scenario: A member links a music service by their public profile, never by signing in
    Given a member who wants their NetEase playlists
    When they link their NetEase profile
    Then the profile is kept with its name and picture and no credentials, and its public playlists sync

  @music/playlists/songs-identified @unit
  Scenario: Every song of a synced playlist gets its AirMeta song
    Given a member whose NetEase playlists are synced
    When their songs are identified
    Then each song is tied to its AirMeta song and album, whether or not MusicBrainz holds it
    And a live, instrumental or remixed version is its own song
    And a song AirMeta cannot answer yet is tried again later, and shown as not identified yet

  @music/playlists/request-missing @unit
  Scenario: Requesting a playlist requests every song the library is missing
    Given a playlist with songs that are held and songs that are missing, some of which MusicBrainz does not hold
    When the member requests the playlist
    Then each missing song they have not already requested is requested as the member, under their approval and weekly quota
    And at most 50 are requested at a time, and what is left is counted
    And no song is skipped because MusicBrainz does not hold it

  @music/playlists/request-button @web
  Scenario: A playlist offers one Request while it has songs to request
    Given a playlist with songs the library is missing
    When the member presses Request on the playlist
    Then they are told how many songs were requested, and how many are left for another press
    And a playlist with nothing to request offers no Request

  @music/playlists/song-filed @unit
  Scenario: A downloaded playlist song is filed on its AirMeta album
    Given a playlist song MusicBrainz does not hold
    When it downloads from a music source
    Then it is filed under its AirMeta album, on its disc and place, and plays from Music → Library

  @music/playlists/identity-stable @unit
  Scenario: Nothing moves when MusicBrainz later holds a song
    Given a song filed, requested and on a playlist under its AirMeta id while MusicBrainz lacked it
    When AirMeta later attaches a MusicBrainz recording to it, or merges it with another id
    Then its file, its request, its playlist entry and its plays stay where they are, under the same page

  @music/playlists/airmeta-match @unit
  Scenario: Identify a playlist song
    When the background job checks a playlist track
    Then AirMeta supplies the song and album using the known track facts
    And a temporary metadata failure leaves the track eligible for retry

  @music/playlists/request-with-original @unit
  Scenario: A playlist request retains the service's original track
    Given a synced public playlist with a NetEase track identified as an AirMeta song
    When the member requests the song, or the playlist it is on
    Then the request retains the original track and uses the same approval, quota and deduplication as a song request
    And the original ID can be used by the NetEase source when AirMeta's reverse lookup is unavailable
    And another source in priority order can fulfil the request using its confirmed ID for that song
    And a local download still uses the original NetEase ID
