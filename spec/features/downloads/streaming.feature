Feature: Playing while downloading
  A film or an episode on its way plays in the web player, Jellyfin clients and Stremio while it
  downloads, reading from the node, and goes on from the storage once it is stored. It needs the
  stream buffer, which the deploy gives the Worker only when the Cloudflare account has R2.

  @downloads/streaming/play-while-downloading @e2e
  Scenario: A film plays while it downloads, and seeks past what has arrived
    Given a film a download node is downloading, playable for the member
    When they press Play and drag the position to a part not downloaded yet
    Then playback starts within seconds, the player shows how far the film has arrived, and after the drag it continues from the new position

  @downloads/streaming/requester-may-play @unit
  Scenario: The requester plays the download that fulfils their request, others wait for the drive
    Given an administrator fulfils a member's request with a download that is still running
    When the requester and another member open the title
    Then the requester can play it while it downloads
    And the other member sees it downloading but cannot play it until it is in the drive

  @downloads/streaming/seek-first @unit
  Scenario: After a drag, the part the player waits for arrives before anything else
    Given a film played while it downloads, whose node sends its parts over a slow link
    When the member drags the position to a part not sent yet
    Then the node sends the part at the new position as soon as it has it, before any later part or any part of the old position
    And the parts after it follow in the order the player reads them

  @downloads/streaming/overlapping-readers @unit
  Scenario: A player reading at two positions at once gets the parts of both
    Given a film played while it downloads
    When the player reads at a new position while it still reads at another, such as the start and the end of the file, or a drag while the old position is still open
    Then the parts of both positions arrive, the newest position's first, and neither waits until it times out

  @downloads/streaming/seek-fast @unit
  Scenario: After a drag, the new position fills within seconds
    Given a film played while it downloads, whose parts are already on the node
    When the member drags the position
    Then the node sends several parts after the new position at once, so the player resumes within a few seconds

  @downloads/streaming/webseed-seek @unit
  Scenario: A drag on a webseed-only torrent does not wait for the bytes before the new position
    Given a film downloading from a webseed alone
    When the member drags the position far into the file
    Then the node asks the webseed for the part at the new position without first fetching the bytes before it

  @downloads/streaming/queued-parts-give-way @unit
  Scenario: A drag does not wait for the parts already asked of the peers
    Given a film downloading from a peer that has already been asked for many parts in a row
    When the member drags the position far past them
    Then the part at the new position arrives before the parts asked for earlier
    And the rest of the film still downloads to the end

  @downloads/streaming/slow-peers-do-not-hold-a-seek @unit
  Scenario: A drag does not wait for the slowest peers
    Given a film downloading from fast peers and from peers that hardly send anything
    When the member drags the position to a part that has not arrived
    Then the parts at the new position arrive before the rest of the film goes on
    And the rest goes on after a while even when no peer has the parts at the new position

  @downloads/streaming/first-part-of-a-seek-comes-first @unit
  Scenario: A drag on a slow connection fetches one part at a time
    Given a film downloading from a single slow peer
    When the member drags the position to a part that has not arrived
    Then the part at the new position arrives before the part after it is asked for
    And it is not given up for the rest of the film while it is still arriving

  @downloads/streaming/buffer-cleanup @unit
  Scenario: What was kept for playing a download is cleared once it ends
    Given a download that is being played while it downloads
    When it finishes and is stored, or it is cancelled
    Then the parts kept for playing it are deleted, and playing it again plays the stored file

  @downloads/streaming/stored-handoff @unit
  Scenario: A film played while it downloads keeps playing once it is stored
    Given a film played while it downloads, whose node reports its progress while the storage takes the last file
    When the storage has the file
    Then the download is completed, and the player goes on from the stored file instead of waiting on the node

  @downloads/streaming/off-without-buffer @unit
  Scenario: Without the stream buffer, a download plays only once it is stored
    Given an instance deployed without the stream buffer, and a film a download node is downloading
    When a member opens the film in the web app, or Stremio asks for its streams
    Then neither offers to play it while it downloads, and the node is not asked for its parts
    And once the film is stored it plays from the storage as usual

  @downloads/streaming/assignment-without-buffer @unit
  Scenario: Without the stream buffer, a download made while it existed is assigned without streaming
    Given an instance deployed without the stream buffer, and a download made while the buffer existed
    When the download is assigned, resumed, re-claimed, re-assigned or re-routed to a node
    Then no assignment asks the node for its parts, so the node uploads none
