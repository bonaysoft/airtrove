Feature: Saving a file with looked-up hashes
  A drive saves a file from the hashes the cache has for it. The instance pays for the look-up, compares
  what was saved with its source, and tells the cache how it went.

  @downloads/hash-cache/look-ups/look-up-never-stops-ingest @unit
  Scenario: A look-up that finds nothing costs the ingest nothing
    Given a request that found a share the instance can look up and a torrent
    When the cache does not know the file, refuses the look-up, or does not answer
    Then the request goes on to its next release, as it would have without the cache
    And after a refusal or no answer the cache is left alone for a while, so that no ingest waits for it again

  @downloads/hash-cache/look-ups/no-look-ups-while-off @unit
  Scenario: Only an instance that reports looks files up
    Given an instance without a cloud account, or with reporting turned off
    When it finds a share on another drive
    Then nothing is looked up, and the share is offered only where its own hashes are enough

  @downloads/hash-cache/look-ups/looked-up-once @unit
  Scenario: Looking a share up again is the same look-up
    Given a share whose files were looked up
    When the same transfer is tried again
    Then its look-ups and outcomes go under the same ids, so they are paid and counted once

  @downloads/hash-cache/look-ups/spot-check-answered @unit
  Scenario: A drive that asks for bytes of the file gets them from its source
    Given hashes the cache gave for a file, and a drive such as Aliyun Drive that also asks for a few bytes of it
    When the file is in a share, or in a torrent a node is downloading
    Then the instance reads only those bytes of the share, or has the node fetch the piece that holds them first, and sends them with the hash
    And bytes that cannot be read within ten seconds leave the drive unasked, and the ingest goes on as it would have
    And nothing is looked up for such a drive when the source cannot be read in part

  @downloads/hash-cache/look-ups/landing-checked @unit
  Scenario: What a drive saved from looked-up hashes is compared with its source
    Given a drive that saved a file from hashes the cache gave
    When random ranges of the saved file and of the share are read
    Then the file is filed when they are the same
    And it is also filed when a range could not be read, because that says nothing about its content

  @downloads/hash-cache/look-ups/landing-undone @unit
  Scenario: A file that is not its source is removed again
    Given a drive that saved a file from hashes the cache gave
    When a range of it differs from the share's
    Then the file is removed from the drive and not filed, and the ingest goes on as after a miss
    And a file that was on the drive before is left there
    And a drive that does not remove the file at once is asked again later

  @downloads/hash-cache/look-ups/outcome-reported @api
  Scenario: The cache learns what a drive did with its hashes
    Given a file that was looked up
    When a drive took or did not know the hashes, or the saved file passed or failed its check
    Then the instance tells the cache, naming exactly the hashes the drive was sent
    And an outcome that could not be sent is sent again later
