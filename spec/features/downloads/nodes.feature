Feature: Download nodes
  A download node runs on hardware the administrator chooses, connects out to the instance, and
  joins it once with a one-time join code. It downloads releases and uploads them to the storage.

  @downloads/nodes/join-with-code @e2e
  Scenario: A node joins with the command an administrator copies, and downloads
    Given an administrator who chose Add node on Admin › Downloads and copied its join command
    When a node started with that command joins the instance
    Then the node shows as online, without the administrator leaving the page
    And a torrent download and a web download on it finish with their files in the storage

  @downloads/nodes/join-code-single-use @api
  Scenario: A join code works once and expires
    Given a join code that was already used, was issued more than 24 hours ago, or was replaced by a newer code
    When a node joins with it
    Then the join is refused and the node is not joined

  @downloads/nodes/only-joined-node-connects @api
  Scenario: Only the node that joined connects as it
    Given a node that joined the instance
    When another node, a replayed connection, or a connection to a disabled node tries to connect as it
    Then it is refused, while the joined node connects
    And joining again with a new code replaces the node and disconnects the old one

  @downloads/nodes/online-while-connected @api
  Scenario: A node shows online while it is connected
    Given a node that joined the instance
    When it connects and greets the instance
    Then the node shows online, and offline once it is gone

  @downloads/nodes/node-status @web
  Scenario: Admin › Downloads shows what each node is doing
    Given hosted download and two nodes of the instance's own, one online and downloading, one offline on an older version
    When an administrator opens Admin › Downloads
    Then the online node shows its speed, its running downloads, what it downloaded this week, and each title it is downloading with progress and time left
    And the offline node says which node new downloads go to while it is away, how many wait for it, and that its version is old, with the command to update it

  @downloads/nodes/storage-upload-speed @web
  Scenario: A node's card tells its upload to storages from what it seeds to other downloaders
    Given an online node uploading a finished download to a storage while it seeds others
    When an administrator opens Admin › Downloads
    Then its upload speed is the speed into the storage, and its seeding speed is shown apart, by that name

  @downloads/nodes/rename-and-remove @web
  Scenario: An administrator renames a node, and removing one asks first
    Given a node on Admin › Downloads
    When the administrator renames it, and then removes it
    Then the new name is saved, and removing asks them to confirm first

  @downloads/nodes/many-instances @unit
  Scenario: One node serves two instances at once
    Given one node joined to two Airtrove instances
    When each instance gives it a download
    Then both downloads run at the same time and each finishes on its own instance and storage

  @downloads/nodes/pause-keeps-data @unit
  Scenario: A paused download keeps its data on the node and resumes where it stopped
    Given a node downloading a torrent for an instance
    When the instance pauses the download, and later resumes it
    Then the transfer stops with the downloaded data kept on the node, and it continues without downloading again what it already has

  @downloads/nodes/no-cloud-without-config @unit
  Scenario: A node that is not hosted never contacts the cloud
    Given a node not set up for hosted download
    When it runs and serves downloads
    Then it opens no connection to the cloud and reports nothing to it

  @downloads/nodes/report-tags @unit
  Scenario: A node reports the tags and duration it reads from each file, and chooses none
    Given a node that finished a download holding tagged audio files and other files
    When it submits the download's files
    Then each audio file carries the album, artists, disc, track, title and duration read from its content, whatever its extension
    And every file is still reported, and a file it cannot read is reported without tags
    And an MP3's duration comes from its Xing, Info or VBRI header when it has one, and otherwise from counting its frames
    And an MP4 or Matroska video carries the duration its content gives
    And a cut or damaged audio file reports no duration rather than a wrong one
    And a server that predates tags accepts the same submission, and a node that reports none is archived by names

  @downloads/nodes/web-download-named-by-its-link @unit
  Scenario: A web download is named by the link it was given, even through a redirect
    Given a web download whose link redirects to a CDN, as the link of a song an indexer serves as a file may
    When a node downloads it
    Then the file it holds has the name and format the link gave, such as the song's name with the audio's own format
    And the CDN's path and extension do not become the file's name

  @downloads/nodes/web-download-name-fits @unit
  Scenario: A web download is saved under a name the disk accepts, however long its link or title
    Given a web download whose link ends in a token longer than a file name may be, and whose own name cannot be read
    When a node downloads it
    Then the file is saved, under a short name with the format its content type gives
    And a name the link gives that is longer than a file name may be is shortened, keeping its format

  @downloads/nodes/reconnect-backoff @unit
  Scenario: A node whose instance is unreachable slows its reconnects and stops warning each time
    Given a node whose instance it cannot reach, such as a host that no longer resolves
    When it retries the connection
    Then it reconnects less and less often, up to a long wait, and stops warning about every attempt once the failure is clearly persistent

  @downloads/nodes/refused-after-kill @unit
  Scenario: A node that was killed deletes an instance's downloads once the instance refuses it
    Given a node killed while it held paused downloads of two instances
    When it starts again and one of the instances refuses it, because its downloader was deleted there or its key was revoked
    Then the node forgets that instance and nothing of its downloads is left on the node, also after another restart
    And the other instance's downloads keep their files

  @downloads/nodes/joined-again-as-new @unit
  Scenario: A node that joins its instance again as a new downloader deletes what the old one left
    Given a node that holds downloads of an instance, running or left paused from before it was killed
    When it joins that instance again and the instance makes it a new downloader
    Then nothing of the old downloader's downloads is left on the node, also after another restart
    And the new downloader's downloads and another instance's downloads keep their files
    And a join that fails, or that returns the same downloader, deletes nothing

  @downloads/nodes/unreachable-keeps-data @unit
  Scenario: A node keeps its downloads while an instance is unreachable or failing
    Given a node killed while it held a paused download
    When it starts again and the instance cannot be reached or answers with a server error
    Then the node keeps the download's files and its place at that instance, and keeps trying to connect

  @downloads/nodes/rpc-refuses-writes @unit
  Scenario: A node answers questions about its downloads but refuses to change them that way
    Given a node connected to an instance
    When the instance asks it to add, pause or remove a download as an aria2 client would
    Then the node refuses, and its downloads are started, paused and removed only as the instance assigns them

  @downloads/nodes/rpc-answers-own-instance-only @unit
  Scenario: A node tells an instance only about that instance's downloads
    Given one node joined to two instances, downloading for each
    When one instance asks the node what it is downloading
    Then the node answers with that instance's downloads and none of the other's

  @downloads/nodes/broken-frame-ignored @api
  Scenario: A message that breaks the channel's format is ignored
    Given a node connected to the instance
    When the node or the instance receives a message that does not match the channel's format
    Then the message is dropped and logged, and the connection keeps working

  @downloads/nodes/node-totals @api
  Scenario: Admin › Downloads shows each online node's own totals
    Given a node that is online and downloading
    When an administrator opens Admin › Downloads
    Then the node's card shows how many downloads it has running, waiting and stopped, its total download and upload speed, the free space on its disk and how many downloads it runs at once, as the node itself reports them
    And the page asks the instance once, and the instance asks the nodes, not the browser

  @downloads/nodes/offline-node-stored-details @api
  Scenario: An offline node's card shows what the instance kept about it
    Given a node that is offline, or too old to report its totals
    When an administrator opens Admin › Downloads
    Then its card shows the details the instance kept about it, without the node's own totals

  @downloads/nodes/capabilities-shown @api
  Scenario: A node's card shows what the node supports
    Given a node that greeted the instance with what it supports, such as magnet links and web downloads
    When an administrator opens Admin › Downloads
    Then the node's card lists what it supports, as it last said

  @downloads/nodes/lapsed-claim-waits @api
  Scenario: A hosted download whose claim lapsed waits again instead of failing
    Given a hosted download a hosted node claimed, whose claim lapsed on the node before the instance answered
    When the node turns the late download down because it no longer holds the claim
    Then the download waits its turn again, without an error, and a hosted node can claim it once more

  @downloads/nodes/version-and-commit-shown @api
  Scenario: A node reports the commit it was built from beside its version
    Given a node built from version 1.2.0 and commit abc1234, and an older node built from version 0.8.7 with no commit
    When each node joins the instance and greets it, and an administrator opens Admin › Downloads
    Then the newer node's card shows v1.2.0 · abc1234, and the older node's card shows only v0.8.7
    And the instance keeps each node's commit, with none for the older node
    And a node built locally without a commit reports unknown in its join, hello and startup log

  @downloads/nodes/commit-beside-version-on-card @web
  Scenario: A node's card shows the commit it was built from beside its version, and only its version for an older node
    Given a node built from version 1.2.0 and commit abc1234, and older nodes built from version 0.8.7 without a commit
    When an administrator opens Admin › Downloads
    Then the newer node's card shows v1.2.0 · abc1234, and each older node's card shows only v0.8.7

  @downloads/nodes/hosted-reconnect-refreshes-build @api
  Scenario: A hosted node that reconnects with a new build is the one the hosted downloader shows
    Given a hosted attachment with two joined nodes
    When one node reconnects and greets the instance with a new version and commit
    Then its stored row carries the new version and commit
    And the hosted downloader shows that node with the new version and commit
