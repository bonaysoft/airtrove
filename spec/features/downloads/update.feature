Feature: Updating a node
  A native download node keeps itself current: it checks a release channel for a newer binary,
  installs the new one once no download is running, and restarts itself, returning to the previous
  binary when a new one never comes up healthy.

  @downloads/update/newer-version @unit
  Scenario: A node takes a newer build of its channel
    Given a node running a build of its channel
    When the channel publishes a newer build
    Then the node sees it as newer and takes it, while a build of the same or an older version is left alone

  @downloads/update/checksum-mismatch-aborts @unit
  Scenario: A build whose checksum or size does not match is never installed
    Given a node downloading a new build
    When the download's size or checksum does not match the channel's manifest
    Then the node discards the download and keeps the running binary

  @downloads/update/rollback @unit
  Scenario: A node returns to its previous binary when an update never comes up healthy
    Given a node that installed an update and restarted into it
    When the new binary fails to come up healthy three times
    Then the node restores the previous binary and never tries the failed version again

  @downloads/update/drains-before-restart @unit
  Scenario: A node restarts into an update only once no download is running
    Given a node that has installed an update
    When its downloads are still running
    Then it waits for them to finish, up to a limit, before restarting
