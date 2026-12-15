Feature: Song lyrics
  The web player shows the lyrics of the song it plays. Lyrics come from the song's own file
  first, a sidecar .lrc beside it or lyrics written in its tags, and otherwise from AirMeta by
  the song's MusicBrainz recording. Synced lyrics follow playback; plain lyrics show as text.

  @music/lyrics/file-first @unit
  Scenario: A song's own lyrics come before AirMeta's
    Given a song with a sidecar .lrc, lyrics in its tags and a MusicBrainz recording
    When its lyrics are read
    Then the sidecar answers, then the tags when there is no sidecar, and AirMeta only when the file has none
    And a song with no recording and no lyrics of its own has none

  @music/lyrics/embedded-tags @unit
  Scenario: Lyrics written in a song's tags are read
    Given a song whose tags hold lyrics in an ID3 USLT frame, a Vorbis LYRICS or UNSYNCEDLYRICS comment, or an MP4 ©lyr atom
    When its lyrics are read
    Then those lyrics answer, whether they are LRC or plain text

  @music/lyrics/kept @unit
  Scenario: A song's lyrics are looked for once and kept
    Given a song whose lyrics were read
    When they are read again
    Then the kept answer is served with no read of the file or AirMeta
    And a song with no lyrics is looked for again after a week, and one whose lyrics could not be read after an hour
    And a sidecar .lrc the scan finds later replaces what was kept

  @music/lyrics/served @api
  Scenario: A member reads the lyrics of a song the library holds
    Given a song the library holds with lyrics in AirMeta
    When a signed-in member asks for its lyrics
    Then they get the lyrics, whether they are synced and where they came from
    And a song with no lyrics is answered as not found

  @music/lyrics/jellyfin @api
  Scenario: A Jellyfin client reads a song's lyrics
    Given a song the library holds with lyrics, and one with none
    When a Jellyfin client lists them and asks for their lyrics
    Then the song with lyrics reports them and serves them as timed lines
    And the song known to have none reports none and is answered as not found

  @music/lyrics/follow-playback @web
  Scenario: The player's lyrics follow the song
    Given a member playing a song
    When they open the lyrics
    Then synced lyrics mark the line being sung and move with playback, and choosing a line plays from it
    And plain lyrics show as text, and a song with none says so
