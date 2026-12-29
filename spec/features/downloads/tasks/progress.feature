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


  @downloads/tasks/progress/live-closed-when-revoked @api
  Scenario: A revoked session or a removed member stops following changes live
    Given a signed-in member's browser follows changes live
    When the member's session is revoked from another device, or an administrator removes the member
    Then that browser's connection closes with an authentication signal, while other sessions and members stay connected
    And revoking or closing a connection that had already expired or gone still succeeds


  @downloads/tasks/progress/live-auth-loss-signed-out @web
  Scenario: A browser whose revoked session is refused reconnecting returns to sign-in
    Given a signed-in browser follows changes live
    When its session is revoked and reconnecting is refused
    Then it stops trying to reconnect and shows the sign-in screen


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

  @downloads/tasks/progress/both-transfers-shown @web
  Scenario: A running download shows its download and its upload in the same way everywhere
    Given a download its node is still downloading, and another it has downloaded and is uploading to its storage
    When an administrator looks at them under Admin › Downloads, on a node's card, in the task list or in a task's details, or a member on the Downloads page
    Then the first shows its download's share, speed, bytes and time left
    And the second shows the same of its upload, on the same bar over the finished download, in a colour of its own


  @downloads/tasks/progress/check-reported @unit
  Scenario: A node says how far it has read a finished download before its upload
    Given a node that has downloaded a file for a drive that may already hold it
    When it reads the whole file to prove it to the drive
    Then it reports at once that it is reading, and then how much it has read, until the upload starts
    And a storage that asks for no proof is never shown as being checked


  @downloads/tasks/progress/check-reads-ahead @unit
  Scenario: A node checks a finished download without waiting for one read at a time
    Given a node that has downloaded a file for a drive that may already hold it, on a busy disk
    When it reads the whole file to prove it to the drive
    Then it asks the disk for several parts of the file at once
    And the hashes are those of the file read from start to end


  @downloads/tasks/progress/check-stored @api
  Scenario: An instance keeps how far a node has checked a download only while it is checking
    Given a download its node has finished and is checking before the upload
    When the node reports how much it has read, and later that it is uploading
    Then the download first shows how much was checked, and then its upload
    And reports from a node of the previous release show no check


  @downloads/tasks/progress/check-shown @web
  Scenario: A download being checked before its upload shows how far the check is
    Given a download its node has finished and is checking before the upload
    When a member looks at it on the Downloads page or in their requests, or an administrator under Admin › Downloads
    Then it shows the share and bytes checked, and that it is checking, not a download standing at 100%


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

  @downloads/tasks/progress/connections-and-seeders-reported @unit
  Scenario: A node reports a running download's connections and seeders with its progress
    Given a torrent downloading on a node
    When the node reports its progress
    Then the report carries how many peers the download is connected to and how many seeders it has, beside its bytes and speeds
    And a change in its connections or seeders alone is reported too

  @downloads/tasks/progress/progress-stored @api
  Scenario: An instance keeps the connections and seeders a node reports, and the reason it names for a failure
    Given a download running on a node of the current release
    When the node reports its progress, and later that the download failed
    Then the download keeps its connections and seeders beside its bytes and speeds
    And its failure keeps the reason the node named beside the node's message

  @downloads/tasks/progress/connections-and-seeders-shown @web
  Scenario: A member sees a running download's connections and seeders
    Given a torrent downloading on a node
    When a member looks at it on the Downloads page, or an administrator under Admin › Downloads › Tasks
    Then it shows how many peers it is connected to and how many seeders it has

  @downloads/tasks/progress/failure-coded @unit
  Scenario: A node names the reason a download failed
    Given a download running on a node
    When it fails because its torrent found no metadata, it stalled, its source could not be reached, its storage refused its files or the node's disk filled
    Then the node reports that reason with the failure, beside its own message
    And any other failure is reported as the node's own error

  @downloads/tasks/progress/refusal-named @unit
  Scenario: A download that failed because a storage refused a part says what the storage answered
    Given a node uploading a downloaded file to a storage
    When the storage refuses a part and gives a reason
    Then the download's error names that reason beside the part and the status
    And it repeats nothing else of the answer, such as a signature or an access key

  @downloads/tasks/progress/failure-reason-shown @web
  Scenario: A failed download says why in the member's language
    Given a download whose node failed it for a reason it named
    When a member looks at it on the Downloads page, or an administrator opens it under Admin › Downloads › Tasks
    Then it shows the most specific reason Airtrove knows in their language, such as the storage already having another file there or its space having run out
    And the original message can be read in full, without hovering
    And a failure Airtrove does not recognise shows the message as it was

  @downloads/tasks/progress/previous-node-accepted @api
  Scenario: An instance accepts progress from a node of the previous release
    Given a download running on a node of the previous release, which reports its progress the old way and names no failure reason
    When the node reports its progress, and later that the download failed
    Then the download shows that progress and that failure as before

  @downloads/tasks/progress/previous-instance-served @unit
  Scenario: A node sends an instance of the previous release the progress it understands
    Given a node connected to an instance of the previous release and to one of the current release
    When the node reports a download's progress
    Then the instance of the previous release receives it the old way, and the current one only the new way


  @downloads/tasks/progress/late-filing-shown @api
  Scenario: A file filed after its download ended is shown on an open page
    Given a finished download whose file could not be filed at first, and a member with a page open
    When a later attempt files it
    Then the open page is told and shows it without a reload
