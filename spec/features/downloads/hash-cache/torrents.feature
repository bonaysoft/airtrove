Feature: Looking torrents up
  A torrent is looked up while a node downloads it, so that a drive that has its files saves them itself.

  @downloads/hash-cache/torrents/torrent-looked-up @unit
  Scenario: A torrent's files are looked up while a node downloads them
    Given an instance that reports to the hash cache, and a node that has begun a torrent for a drive that takes looked-up hashes
    When the instance learns which files the torrent holds
    Then it looks up each file it would file, by the torrent and the file's path in it, and saves it to the drive with the hashes it gets
    And the node downloads all the while, so that nothing waits for the cache
    And once every file is saved the download is complete and the node stops

  @downloads/hash-cache/torrents/torrent-saved-by-drive @api
  Scenario: A drive that has a torrent's film saves it without the node's upload
    Given a node that has begun a torrent whose film the hash cache and the drive know
    When the node tells the instance what the torrent holds
    Then the film is filed from the drive's own copy, the node is told to stop, and the cache learns that the copy passed its check

  @downloads/hash-cache/torrents/torrent-checked @unit
  Scenario: What a drive saved for a torrent is compared with the torrent
    Given a drive that saved a file of a torrent from hashes the cache gave
    When random pieces of the saved file are read
    Then the file is filed when their hashes are those the torrent itself lists
    And when one differs the file is removed again, and the node uploads its own

  @downloads/hash-cache/torrents/torrent-needs-check @unit
  Scenario: A torrent's file that could not be checked is not looked up
    Given a torrent a node is downloading
    When a file holds no whole piece of its own, its pieces are too large to read back, or the node cannot tell their hashes
    Then the file is not looked up, and the node downloads and uploads it

  @downloads/hash-cache/torrents/torrent-partly-saved @unit
  Scenario: The node uploads only what the cache could not save
    Given a season of which the drive saved some episodes with looked-up hashes
    When the node has downloaded the season
    Then it uploads the other episodes only, and the download is complete with all of them

  @downloads/hash-cache/torrents/torrent-saved-unnoticed @unit
  Scenario: A copy the instance lost sight of does not stand in the node's way
    Given a drive that may have saved a torrent's file from looked-up hashes without the instance learning of it
    When the node uploads that file
    Then the copy of the same size is removed first, and the node's upload takes its place
    And a file that was on the drive before is never replaced, because nothing is looked up for its place

  @downloads/hash-cache/torrents/torrent-canceled @unit
  Scenario: A download that ends while its file is being saved files nothing
    Given a drive that is saving a file of a torrent from looked-up hashes
    When the download is canceled or fails
    Then the saved file is removed again and not filed, and no other file is looked up

  @downloads/hash-cache/torrents/torrent-not-held-up @unit
  Scenario: A node that is done first uploads its files
    Given a node that finishes a torrent while the instance still looks its files up
    When the node begins to upload
    Then the instance finishes the file it is saving, looks up no other, and takes the rest from the node
