Feature: Hash cache
  Instances share the hashes of files their nodes have read, so that another instance can save the
  same file to a cloud drive without downloading it. An instance connected to a cloud account
  has its nodes report what they read, and earns the look-ups it spends.

  @downloads/hash-cache/hashed-while-read @unit
  Scenario: A node hashes a file while it reads it
    Given a download node of an instance that reports to the hash cache
    When the node reads a whole file to prove or upload it
    Then it computes every hash the cache keeps in that one read
    And a file it read only in part gets no hashes

  @downloads/hash-cache/torrent-path @unit
  Scenario: A torrent's file is reported with its place in the torrent
    Given a torrent of several files downloaded by a node
    When the node reports the files it read
    Then each report names the torrent and the file's path inside it

  @downloads/hash-cache/reported @api
  Scenario: A node reports the files it read to the cloud
    Given an instance connected to a cloud account, with a node of its own or a hosted one
    When the node has read a whole file of one of its downloads
    Then the node reports the file's hashes to the hash cache itself, with a permit of the instance
    And the report counts for the instance's account

  @downloads/hash-cache/permit-names-node @api
  Scenario: A permit serves only the node it was given to
    Given a node that asked its instance for a permit to report
    When another node reports with that permit
    Then the hash cache refuses the report

  @downloads/hash-cache/permit-renewed @unit
  Scenario: A node asks for a new permit when its permit is over
    Given a node with hashes to report
    When its permit has ended or the hash cache no longer takes it
    Then the node asks its instance for a new one and reports with that

  @downloads/hash-cache/report-retried @unit
  Scenario: A report sent again is the same report
    Given a file's hashes that could not be reported because the hash cache could not be reached
    When the node sends them again
    Then they go under the same id, so they count once

  @downloads/hash-cache/report-waits @unit
  Scenario: Reports outlast the write limit and a restart
    Given a node whose reports the hash cache puts off because the account wrote too many
    When the node restarts before they may be sent
    Then it still has them, and sends them when they are accepted again

  @downloads/hash-cache/report-never-fails-download @unit
  Scenario: A report that cannot be made does not affect the download
    Given a node downloading a file
    When the file's hashes cannot be kept or reported
    Then the download finishes as it would have without the report

  @downloads/hash-cache/needs-account @api
  Scenario: An instance without a cloud account has no part in the hash cache
    Given an instance that belongs to no cloud account
    When one of its nodes takes a download
    Then the node is asked for no hashes and gets no permit to report any
    And administrators see nothing about the hash cache

  @downloads/hash-cache/turned-off @api
  Scenario: An administrator turns reporting off and on
    Given an instance that reports to the hash cache
    When an administrator turns reporting off
    Then no node is asked for hashes or permitted to report, and nodes drop the reports they still keep
    And turning it on again resumes reporting

  @downloads/hash-cache/share-looked-up @unit
  Scenario: A share is copied with the hashes the cache has for its files
    Given an instance that reports to the hash cache, and a share on another drive that lists one hash of each of its files
    When the storage it is meant for asks for other hashes
    Then the instance looks each file up by its size and that hash, and copies the share with the hashes it gets
    And nothing is copied before every file the storage still lacks was found
    And a hash missing from the answer rules out only the storages that ask for it

  @downloads/hash-cache/share-keys @unit
  Scenario: Only a hash that is really the file's own is looked up
    Given shares on drives that list hashes of their files
    When they are looked up
    Then Baidu's listed md5 is decoded first, and is only looked up, never given to a drive as the file's own
    And Quark's listed md5 is never looked up

  @downloads/hash-cache/look-up-never-stops-ingest @unit
  Scenario: A look-up that finds nothing costs the ingest nothing
    Given a request that found a share the instance can look up and a torrent
    When the cache does not know the file, refuses the look-up, or does not answer
    Then the request goes on to its next release, as it would have without the cache
    And after a refusal or no answer the cache is left alone for a while, so that no ingest waits for it again

  @downloads/hash-cache/look-up-is-a-chance @unit
  Scenario: A share that needs a look-up does not end the search for a surer one
    Given a request whose search finds a share the instance would have to look up
    When a later page or indexer has a share on the drive it is meant for
    Then the search goes on as it would have without the cache, and finds that share too
    And one search tries at most three shares that need a look-up

  @downloads/hash-cache/looked-up-part-missing @unit
  Scenario: A film the cache helped to copy only in part is downloaded instead
    Given a film in two parts whose first part was copied with looked-up hashes
    When the drive does not have the second part, or saved another file for it
    Then the first part is removed from the drive again, and the request goes on to its next release

  @downloads/hash-cache/spot-check-answered @unit
  Scenario: A drive that asks for bytes of the file gets them from its source
    Given hashes the cache gave for a file, and a drive such as Aliyun Drive that also asks for a few bytes of it
    When the file is in a share, or in a torrent a node is downloading
    Then the instance reads only those bytes of the share, or has the node fetch the piece that holds them first, and sends them with the hash
    And bytes that cannot be read within ten seconds leave the drive unasked, and the ingest goes on as it would have
    And nothing is looked up for such a drive when the source cannot be read in part

  @downloads/hash-cache/landing-checked @unit
  Scenario: What a drive saved from looked-up hashes is compared with its source
    Given a drive that saved a file from hashes the cache gave
    When random ranges of the saved file and of the share are read
    Then the file is filed when they are the same
    And it is also filed when a range could not be read, because that says nothing about its content

  @downloads/hash-cache/landing-undone @unit
  Scenario: A file that is not its source is removed again
    Given a drive that saved a file from hashes the cache gave
    When a range of it differs from the share's
    Then the file is removed from the drive and not filed, and the ingest goes on as after a miss
    And a file that was on the drive before is left there
    And a drive that does not remove the file at once is asked again later

  @downloads/hash-cache/outcome-reported @api
  Scenario: The cache learns what a drive did with its hashes
    Given a file that was looked up
    When a drive took or did not know the hashes, or the saved file passed or failed its check
    Then the instance tells the cache, naming exactly the hashes the drive was sent
    And an outcome that could not be sent is sent again later

  @downloads/hash-cache/looked-up-once @unit
  Scenario: Looking a share up again is the same look-up
    Given a share whose files were looked up
    When the same transfer is tried again
    Then its look-ups and outcomes go under the same ids, so they are paid and counted once

  @downloads/hash-cache/torrent-looked-up @unit
  Scenario: A torrent's files are looked up while a node downloads them
    Given an instance that reports to the hash cache, and a node that has begun a torrent for a drive that takes looked-up hashes
    When the instance learns which files the torrent holds
    Then it looks up each file it would file, by the torrent and the file's path in it, and saves it to the drive with the hashes it gets
    And the node downloads all the while, so that nothing waits for the cache
    And once every file is saved the download is complete and the node stops

  @downloads/hash-cache/torrent-saved-by-drive @api
  Scenario: A drive that has a torrent's film saves it without the node's upload
    Given a node that has begun a torrent whose film the hash cache and the drive know
    When the node tells the instance what the torrent holds
    Then the film is filed from the drive's own copy, the node is told to stop, and the cache learns that the copy passed its check

  @downloads/hash-cache/torrent-checked @unit
  Scenario: What a drive saved for a torrent is compared with the torrent
    Given a drive that saved a file of a torrent from hashes the cache gave
    When random pieces of the saved file are read
    Then the file is filed when their hashes are those the torrent itself lists
    And when one differs the file is removed again, and the node uploads its own

  @downloads/hash-cache/torrent-needs-check @unit
  Scenario: A torrent's file that could not be checked is not looked up
    Given a torrent a node is downloading
    When a file holds no whole piece of its own, its pieces are too large to read back, or the node cannot tell their hashes
    Then the file is not looked up, and the node downloads and uploads it

  @downloads/hash-cache/torrent-partly-saved @unit
  Scenario: The node uploads only what the cache could not save
    Given a season of which the drive saved some episodes with looked-up hashes
    When the node has downloaded the season
    Then it uploads the other episodes only, and the download is complete with all of them

  @downloads/hash-cache/torrent-saved-unnoticed @unit
  Scenario: A copy the instance lost sight of does not stand in the node's way
    Given a drive that may have saved a torrent's file from looked-up hashes without the instance learning of it
    When the node uploads that file
    Then the copy of the same size is removed first, and the node's upload takes its place
    And a file that was on the drive before is never replaced, because nothing is looked up for its place

  @downloads/hash-cache/torrent-canceled @unit
  Scenario: A download that ends while its file is being saved files nothing
    Given a drive that is saving a file of a torrent from looked-up hashes
    When the download is canceled or fails
    Then the saved file is removed again and not filed, and no other file is looked up

  @downloads/hash-cache/torrent-not-held-up @unit
  Scenario: A node that is done first uploads its files
    Given a node that finishes a torrent while the instance still looks its files up
    When the node begins to upload
    Then the instance finishes the file it is saving, looks up no other, and takes the rest from the node

  @downloads/hash-cache/no-look-ups-while-off @unit
  Scenario: Only an instance that reports looks files up
    Given an instance without a cloud account, or with reporting turned off
    When it finds a share on another drive
    Then nothing is looked up, and the share is offered only where its own hashes are enough

  @downloads/hash-cache/switch-shown @web
  Scenario: Admin › Downloads shows the instance's part in the hash cache
    Given an instance connected to a cloud account
    When an administrator opens Admin › Downloads
    Then hosted download shows what is sent, what it earns, the look-ups left and a switch
    And while the switch is off the page says that nothing is looked up either
    And a change the cloud did not take leaves the switch as it was and says so

  @downloads/hash-cache/onboarding-says-so @web
  Scenario: Onboarding says what connecting an account sends
    Given an administrator setting up a new instance
    When they reach the choice of a downloader
    Then hosted download says that connecting joins the hash cache, what is sent, what it earns and where to turn it off
