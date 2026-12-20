Feature: Progress and live following
  A download's node reports its progress, and members follow running downloads live on the Downloads
  page and under Admin › Downloads › Tasks.

  @downloads/tasks/progress/live-progress @web
  Scenario: A running download's progress updates as it happens
    Given the Downloads page shows a running download
    When the download's node reports new bytes and speed
    Then the card shows them without a reload or anything the member does


  @downloads/tasks/progress/live-change-reconciles @web
  Scenario: A download that changes state shows its new state
    Given the Downloads page is following its downloads live
    When a download changes state, such as finishing
    Then the page reads the list again once and shows the new state


  @downloads/tasks/progress/no-polling-while-live @web
  Scenario: Nothing asks for the downloads again while they are followed live
    Given the Downloads page is following a running download live
    When nothing changes
    Then the page asks for nothing more


  @downloads/tasks/progress/polls-while-live-down @web
  Scenario: Pages ask for downloads again while the live connection is down
    Given a page that follows a running download
    When it can no longer follow it live
    Then it asks for the download at intervals, and stops when it follows it live again


  @downloads/tasks/progress/live-connection-signed-in-only @api
  Scenario: Only a signed-in browser follows changes live
    Given a signed-in member and a visitor without a session
    When each asks to follow changes live
    Then the member's browser follows them and the visitor is refused
    And only an administrator's browser hears that a node or a storage scan changed


  @downloads/tasks/progress/progress-pushed @unit
  Scenario: A node's progress and a download's state change reach the browsers following it
    Given a signed-in member's browser follows changes live and a node runs a download
    When the node reports progress, and then the download changes state
    Then the browser receives the new bytes and speed, and then that the download changed, without asking


  @downloads/tasks/progress/quiet-progress @unit
  Scenario: A node reports a download's progress only when it changes
    Given a download running on a node that makes no progress, such as a torrent waiting for its metadata or one with no peers
    When time passes
    Then the node reports its progress once and sends nothing more until the progress changes
    And while a download moves, its node reports its progress at most every ten seconds unless the node is set otherwise


  @downloads/tasks/progress/upload-within-part @unit
  Scenario: A download's upload shows how much of the file the storage has received
    Given a node uploading a downloaded file to a storage, part by part
    When the node sends the bytes of a part
    Then its progress counts those bytes as they go out, and a part sent again only once

  @downloads/tasks/progress/upload-share-shown @web
  Scenario: A download uploading to its storage shows the share uploaded
    Given a download whose node has downloaded the whole file and is uploading it
    When a member looks at the download
    Then it shows the share of the file uploaded, not the share downloaded


  @downloads/tasks/progress/unchanged-progress-ignored @api
  Scenario: A progress report that changes nothing is neither stored nor announced
    Given a download running on a node, whose node reports the same progress again, as an older node does every few seconds
    When the report arrives
    Then the download is not written again and no browser following it hears of it
    And a report with new bytes, a new speed or a new stage is stored and announced as before


  @downloads/tasks/progress/zero-speed-stored @api
  Scenario: A download whose transfer stops shows no transfer speed
    Given a download running on a node at a non-zero speed
    When the node reports a speed of zero
    Then the stored speed becomes zero and the card shows no transfer speed
    And a report from an older node that omits the speed leaves the stored speed as it was


  @downloads/tasks/progress/stalled-torrent-fails @unit
  Scenario: A torrent that stalls fails, saying why
    Given a torrent download running on a node
    When it receives no metadata within an hour, or no new bytes for six hours, while it is not paused
    Then the download fails, saying that the torrent stalled
    And a slow torrent that keeps receiving bytes, a paused one, or one whose files are being stored is never failed for stalling


  @downloads/tasks/progress/terminal-stays-terminal @api
  Scenario: A finished download stays finished when an old update arrives
    Given a download that has already ended
    When the node sends an earlier progress update
    Then the download keeps its final status and progress

  @downloads/tasks/progress/queued-tasks-wait @unit
  Scenario: A node that caps its tasks queues the rest and reports them as queued
    Given a node set to run at most one download at a time
    When its instance assigns a second download while one runs
    Then the second download waits, is reported as queued rather than failed or stalled, and starts when the first frees its slot

  @downloads/tasks/progress/node-queued @api
  Scenario: A download a node queues shows as queued and returns to running when the node starts it
    Given a download assigned to a node
    When the node reports it as queued
    Then the download shows as queued
    And when the node then reports the download running, it shows as running again
