Feature: Looking shares up
  A share on one drive is copied to another with the hashes the cache has for its files.

  @downloads/hash-cache/shares/share-looked-up @unit
  Scenario: A share is copied with the hashes the cache has for its files
    Given an instance that reports to the hash cache, and a share on another drive that lists one hash of each of its files
    When the storage it is meant for asks for other hashes
    Then the instance looks each file up by its size and that hash, and copies the share with the hashes it gets
    And nothing is copied before every file the storage still lacks was found
    And a hash missing from the answer rules out only the storages that ask for it

  @downloads/hash-cache/shares/share-keys @unit
  Scenario: Only a hash that is really the file's own is looked up
    Given shares on drives that list hashes of their files
    When they are looked up
    Then Baidu's listed md5 is decoded first, and is only looked up, never given to a drive as the file's own
    And Quark's listed md5 is never looked up

  @downloads/hash-cache/shares/look-up-is-a-chance @unit
  Scenario: A share that needs a look-up does not end the search for a surer one
    Given a request whose search finds a share the instance would have to look up
    When a later page or indexer has a share on the drive it is meant for
    Then the search goes on as it would have without the cache, and finds that share too
    And one search tries at most three shares that need a look-up

  @downloads/hash-cache/shares/looked-up-part-missing @unit
  Scenario: A film the cache helped to copy only in part is downloaded instead
    Given a film in two parts whose first part was copied with looked-up hashes
    When the drive does not have the second part, or saved another file for it
    Then the first part is removed from the drive again, and the request goes on to its next release

  @downloads/hash-cache/shares/sign-in-without-look-ups @unit
  Scenario: A storage whose sign-in takes no looked-up hashes is offered no copy that needs a look-up
    Given a China Mobile storage signed in with an application
    When a request or a manual ingest looks for a copy to bring onto it
    Then no copy that needs a look-up is offered to it
    And a China Mobile storage signed in on the web keeps those copies
