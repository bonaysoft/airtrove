Feature: Synced playlists
  A music connector such as NetEase Cloud Music only brings in the member's playlists. Their songs
  are matched to MusicBrainz, and a matched song can be requested and filed in the library.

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

  @music/playlists/songs-matched @unit
  Scenario: Songs of a synced playlist are matched to MusicBrainz
    Given a member whose NetEase playlists are synced
    When their songs are matched
    Then each song MusicBrainz knows, by title, artist and length, is tied to its MusicBrainz recording and album
    And a live, instrumental or remixed version is only tied to the same kind of version
    And a song MusicBrainz does not know is marked as not found, and is looked up again a week later

  @music/playlists/unmatched-shown @web
  Scenario: A playlist shows which songs are not matched to MusicBrainz
    Given a synced playlist with a song MusicBrainz does not know
    When a member opens the playlist
    Then that song is marked as not on MusicBrainz and cannot be requested
    And a matched song offers Request, or shows where its request stands

  @music/playlists/request-missing @unit
  Scenario: Requesting a playlist requests the matched songs the library is missing
    Given a playlist with songs that are held, matched to MusicBrainz but missing, and not matched
    When the member requests the playlist
    Then each matched missing song they have not already requested is requested as the member, under their approval and weekly quota
    And at most 50 are requested at a time, and what is left is counted
    And held songs and songs MusicBrainz does not know are not requested

  @music/playlists/request-button @web
  Scenario: A playlist offers one Request while it has songs to request
    Given a playlist with matched songs the library is missing
    When the member presses Request on the playlist
    Then they are told how many songs were requested, and how many are left for another press
    And a playlist with nothing to request offers no Request

  @music/playlists/song-filed @unit
  Scenario: A downloaded playlist song is filed on its MusicBrainz album
    Given a playlist song tied to a MusicBrainz recording and album
    When it downloads
    Then it is filed under that album and placed on its MusicBrainz track, and plays from Music → Library
    And a song downloaded before it was matched moves onto its album and track once it is matched, where its file already is

  @music/playlists/airmeta-match @unit
  Scenario: Match a playlist recording
    When the background job checks a playlist track
    Then AirMeta supplies the recording and album match using the known track facts
    And a temporary metadata failure leaves the track eligible for retry

  @music/playlists/request-with-original @unit
  Scenario: A playlist request retains the service's original track
    Given a synced public playlist with a NetEase track matched to a MusicBrainz recording
    When the member requests the song, or the playlist it is on
    Then the request retains the original track and uses the same approval, quota and deduplication as a recording request
    And the original ID can be used by the NetEase source when AirMeta's reverse lookup is unavailable
    And another source in priority order can fulfil the request using its confirmed ID for that recording
    And a local download still uses the original NetEase ID
