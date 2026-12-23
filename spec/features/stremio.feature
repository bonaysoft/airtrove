Feature: Stremio addon
  Airtrove serves a Stremio addon for each member, so films and series play from Stremio:
  from the drive when it holds them, or while they download when it does not.

  @stremio/install @api
  Scenario: A member installs their addon in Stremio
    Given an Airtrove member
    When they open their Stremio install link from Settings › Players
    Then Stremio installs the addon and gets streams for films and series

  @stremio/cached-stream @api
  Scenario: A title in the drive plays straight from the storage
    Given the drive holds the film
    When Stremio asks for its streams and picks "Cached"
    Then it plays straight from the storage

  @stremio/quark-hls @api
  Scenario: A Quark film offered only as HLS plays through Airtrove
    Given the drive holds a film that Quark offers only as an HLS transcode
    When Stremio asks for its streams and picks "Cached"
    Then it plays as a playlist whose parts are all read through Airtrove, and no Quark-signed address reaches the player

  @stremio/cached-stream-reread @unit
  Scenario: A cached title starts without asking the storage for every read
    Given Stremio has just started playing a cached film
    When its player reads the start, the end and other parts of the file before the first frame
    Then every read after the first goes to the same place without asking the storage again
    And a file the storage no longer holds, and that nobody opened in the last few minutes, still says it is missing

  @stremio/cached-with-alternatives @unit
  Scenario: A cached title still offers its other releases
    Given the drive holds one release of the film
    When Stremio asks for its streams
    Then the cached stream comes first, followed by the other releases that pass the rules, and the cached release is not offered again

  @stremio/live-stream @e2e
  Scenario: A title the drive does not hold streams while it downloads
    Given the drive does not hold the film
    When Stremio picks "Stream while downloading"
    Then playback starts and can be seeked, and once the download finishes the film is in the library and in Jellyfin clients

  @stremio/no-downloader @unit
  Scenario: Without a downloader only what the drive holds is offered
    Given an instance on which no downloader has been set up
    When Stremio asks for a title's streams
    Then only the files in the drive are offered, and no indexer is searched

  @stremio/release-rules @unit
  Scenario: Streams to download follow the fulfilment rules and indexer priority
    Given the drive does not hold the film and the instance has fulfilment rules
    When Stremio asks for its streams
    Then only releases of that title that pass the rules are offered, searched and ranked as a request's are, so the first stream is the release a request would get

  @stremio/active-download @unit
  Scenario: A download already running is offered first and reused
    Given the film is already downloading on a download node
    When Stremio asks for its streams and picks it
    Then the running download appears first and playback reuses it without starting a second download

  @stremio/token-reset @api
  Scenario: Resetting the addon link stops the old one
    Given a member who reset their Stremio addon link
    When the old link is used
    Then it is refused, and the new link works

  @stremio/secret-change @api
  Scenario: The install link keeps working after the instance's secret changes
    Given a member whose Stremio link was made under an older instance secret
    When they read their Stremio install link from Settings › Players
    Then Stremio installs the addon with that link, while the old link is refused

  @stremio/concurrency-limit @api
  Scenario: A stream past the member's limit of downloads at once is refused
    Given a member who already has as many streams downloading at once as the limit allows, such as an earlier one they resumed in Downloads
    When they start another one
    Then it is refused with how many are downloading and the limit
    And no stream is started or paused
    But a member's only stream never counts against the release they switch to, unless it cannot be paused yet

  @stremio/switch-release @unit
  Scenario: Picking another release pauses the user's earlier stream
    Given a user is streaming one release of a film while it downloads
    And the earlier stream may still be waiting for a hosted node
    When they pick another release in Stremio
    Then the other release plays, even when the limit is one stream at once
    And the earlier download is paused, not canceled, and another user's downloads are untouched
    And a queued earlier stream is never taken by a node afterwards
    And the user's other downloads are untouched
    When they pick the first release again
    Then its download resumes instead of starting over

  @stremio/queued-stream @unit
  Scenario: A stream waiting for its turn on hosted download tells the player to retry
    Given hosted download already runs as many downloads as the account may at once
    When Stremio picks a stream that is not downloading yet, and asks again later
    Then the download waits its turn instead of being refused, and the player is told to retry after a while
    And the retry reuses the same download instead of starting another
