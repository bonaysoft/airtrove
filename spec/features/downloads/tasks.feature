Feature: Download tasks
  Downloads run on the instance's download nodes and are stored in its storages. Members follow
  them live on the Downloads page, and administrators see every member's downloads under
  Admin › Downloads › Tasks. A download can be paused, resumed, retried and removed.

  @downloads/tasks/shared-downloaders @api
  Scenario: Another administrator downloads on the shared nodes and storage without setting anything up
    Given an administrator has added a download node and a default storage
    And another administrator who has set up nothing
    When that administrator starts a download
    Then it runs on the shared node and is stored in the default storage, and every member sees the shared downloaders

  @downloads/tasks/stored-where-asked @api
  Scenario: A download started for a storage runs on the node the instance picks
    Given an administrator with a storage and a download node that is online
    When an administrator starts a download for that storage, naming no node
    Then it runs on the node the instance picks and is stored in that storage
    And while no node is online it is refused, saying that none is

  @downloads/tasks/film-stored @api
  Scenario: A finished film is stored in its own folder, without the release's extras
    Given a node that downloaded a film release holding the film, a sample and an info file
    When the download finishes
    Then only the film is stored, in the storage's films folder under its title and year, and the download completes

  @downloads/tasks/season-pack-stored-per-episode @api
  Scenario: A finished season pack stores each episode in its season's folder
    Given a node that downloaded a release holding two episodes of a season
    When the download finishes
    Then each episode is stored under the series' title and year, in its season's folder, named by its episode
    And the download completes only once both are stored
    And its result names the season's first episode

  @downloads/tasks/archive-one-pipeline @unit
  Scenario: Every kind of download is archived by identifying each file against the work
    Given finished downloads of a film, a season pack, an album and a book
    When each is archived
    Then every file is either placed on the work it was identified as, or left out with the reason it was not
    And a download with no file placed is refused, naming each file left out and why

  @downloads/tasks/film-main-feature @api
  Scenario: A film release stores the film and leaves other videos out
    Given a node that downloaded a film release holding the film, a featurette outside an extras folder and an episode-named video
    When the download finishes
    Then only the film is stored under its title and year, and the download lists the other videos as left out with their reasons
    And a film split into parts such as CD1 and CD2 stores each part
    And a release whose film file names another film of another year is refused

  @downloads/tasks/episodes-need-numbers @api
  Scenario: A season pack stores only the videos that carry an episode
    Given a node that downloaded a series release holding two numbered episodes and a video with no episode number
    When the download finishes
    Then the two episodes are stored in their season's folder and the unnumbered video is listed as left out
    And an anime release numbered by absolute episode is still stored

  @downloads/tasks/left-out-files @e2e
  Scenario: A download's details say which files were left out and why
    Given a finished or refused download that left files out
    When a member opens its details
    Then each file left out is listed with its reason in the member's language

  @downloads/tasks/reconnect @api
  Scenario: A download returns to its node after the node restarts
    Given a download running on a node
    When the node goes away
    Then the download keeps its recorded progress and shows no transfer speed
    When the node returns
    Then it receives the download again

  @downloads/tasks/reconnect-finishes @e2e
  Scenario: A download can finish after the node restarts
    Given a download that has started transferring on a node
    When the node restarts
    Then the download finishes and is archived to storage

  @downloads/tasks/live-progress @web
  Scenario: A running download's progress updates as it happens
    Given the Downloads page shows a running download
    When the download's node reports new bytes and speed
    Then the card shows them without a reload or anything the member does

  @downloads/tasks/live-change-reconciles @web
  Scenario: A download that changes state shows its new state
    Given the Downloads page is following its downloads live
    When a download changes state, such as finishing
    Then the page reads the list again once and shows the new state

  @downloads/tasks/no-polling-while-live @web
  Scenario: Nothing asks for the downloads again while they are followed live
    Given the Downloads page is following a running download live
    When nothing changes
    Then the page asks for nothing more

  @downloads/tasks/polls-while-live-down @web
  Scenario: Pages ask for downloads again while the live connection is down
    Given a page that follows a running download
    When it can no longer follow it live
    Then it asks for the download at intervals, and stops when it follows it live again

  @downloads/tasks/live-connection-signed-in-only @api
  Scenario: Only a signed-in browser follows changes live
    Given a signed-in member and a visitor without a session
    When each asks to follow changes live
    Then the member's browser follows them and the visitor is refused
    And only an administrator's browser hears that a node or a storage scan changed

  @downloads/tasks/progress-pushed @unit
  Scenario: A node's progress and a download's state change reach the browsers following it
    Given a signed-in member's browser follows changes live and a node runs a download
    When the node reports progress, and then the download changes state
    Then the browser receives the new bytes and speed, and then that the download changed, without asking

  @downloads/tasks/quiet-progress @unit
  Scenario: A node reports a download's progress only when it changes
    Given a download running on a node that makes no progress, such as a torrent waiting for its metadata or one with no peers
    When time passes
    Then the node reports its progress once and sends nothing more until the progress changes
    And while a download moves, its node reports its progress at most every ten seconds unless the node is set otherwise

  @downloads/tasks/unchanged-progress-ignored @api
  Scenario: A progress report that changes nothing is neither stored nor announced
    Given a download running on a node, whose node reports the same progress again, as an older node does every few seconds
    When the report arrives
    Then the download is not written again and no browser following it hears of it
    And a report with new bytes, a new speed or a new stage is stored and announced as before

  @downloads/tasks/zero-speed-stored @api
  Scenario: A download whose transfer stops shows no transfer speed
    Given a download running on a node at a non-zero speed
    When the node reports a speed of zero
    Then the stored speed becomes zero and the card shows no transfer speed
    And a report from an older node that omits the speed leaves the stored speed as it was

  @downloads/tasks/stalled-torrent-fails @unit
  Scenario: A torrent that stalls fails, saying why
    Given a torrent download running on a node
    When it receives no metadata within an hour, or no new bytes for six hours, while it is not paused
    Then the download fails, saying that the torrent stalled
    And a slow torrent that keeps receiving bytes, a paused one, or one whose files are being stored is never failed for stalling

  @downloads/tasks/status-language @web
  Scenario: A member can read every download status in their language
    Given a download in any status
    When the member reads its status
    Then the status uses the member's selected language

  @downloads/tasks/cancel-stage @api
  Scenario: A cancelled download has no transfer stage
    Given a download with a transfer stage
    When the member or the node cancels it
    Then the cancelled download has no transfer stage

  @downloads/tasks/details @web
  Scenario: A download's details show its release, transfer, storage and files
    Given running and failed downloads under Admin › Downloads › Tasks
    When an administrator opens one
    Then it shows the release name, its pieces, source, node, transfer speeds, where it is stored and its files
    And they can cancel a running or queued download from there

  @downloads/tasks/started-from-stremio-shows-title @unit
  Scenario: A download started from Stremio shows its title
    Given a film or an episode downloading because it was played in Stremio, with no request
    When an administrator opens Admin › Downloads › Tasks
    Then the download shows the title's name, poster and season as a requested one does, and its episode can be watched while it downloads

  @downloads/tasks/terminal-stays-terminal @api
  Scenario: A finished download stays finished when an old update arrives
    Given a download that has already ended
    When the node sends an earlier progress update
    Then the download keeps its final status and progress

  @downloads/tasks/retry-failed @web
  Scenario: A failed download shows why and can run again
    Given a download that failed while it was being stored
    When the member opens the Downloads page
    Then its card shows the reason it failed, with Retry and Remove

  @downloads/tasks/retry-takes-over @unit
  Scenario: Retrying a failed download runs it again in its place
    Given a download that failed
    When the member retries it
    Then it runs again as a new download with the same release, node and storage, which takes over the request it fulfils, and the failed one is removed

  @downloads/tasks/routing-order @unit
  Scenario: Downloads go to the nodes in the administrator's order
    Given an administrator has ordered hosted download before a node of their own
    When a download is started without naming a node
    Then it goes to hosted download
    And while it still waits for a hosted node and the node of their own is online, it moves there
    And a download that has already started stays where it is

  @downloads/tasks/pause-resume @e2e
  Scenario: A member pauses a download and resumes it where it stopped
    Given a download running on a download node
    When the member pauses it
    Then it shows as paused and keeps what it downloaded
    When the member resumes it
    Then it continues where it stopped

  @downloads/tasks/pause-offline @api
  Scenario: A member pauses a download while its node is away
    Given a download waiting for its download node
    When the member pauses it
    Then it shows as paused and stays paused when the node returns
    When the member resumes it
    Then it starts on the node

  @downloads/tasks/cancel-paused @web
  Scenario: A member can cancel a paused download from Downloads
    Given a paused download on the Downloads page
    When the member cancels it
    Then the download shows as cancelled

  @downloads/tasks/pause-limit @unit
  Scenario: A download paused too long is cancelled
    Given the instance's pause limit is 30 minutes
    When a download has been paused for longer than that
    Then it is cancelled

  @downloads/tasks/restart-keeps-data @unit
  Scenario: A node stopped in the middle of a download keeps what it downloaded
    Given a download a node has partly downloaded
    When the node stops and starts again
    Then it keeps the downloaded data and checks it, instead of downloading the whole again

  @downloads/tasks/release-group-name-filed @unit
  Scenario: A media file named after its release group is filed
    Given a film download whose video file ends with its release group's name, such as -RARBG or -ETRG
    When it is archived
    Then the video file is filed instead of being left out as junk
    And sample and trailer files are still left out

  @downloads/tasks/manifest-retry @unit
  Scenario: Submitting a download manifest retries transient errors with backoff and fails immediately on a client refusal
    Given a downloader submitting a download manifest
    When the instance answers with a transient network or server error
    Then the manifest is submitted again with backoff
    And a definite client refusal fails immediately without retrying
