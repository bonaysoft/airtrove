Feature: Reporting hashes
  The nodes of an instance connected to a cloud account report the hashes of the files they read,
  and what they report earns the look-ups the instance spends.

  @downloads/hash-cache/reporting/hashed-while-read @unit
  Scenario: A node hashes a file while it reads it
    Given a download node of an instance that reports to the hash cache
    When the node reads a whole file to prove or upload it
    Then it computes every hash the cache keeps in that one read
    And a file it read only in part gets no hashes

  @downloads/hash-cache/reporting/torrent-path @unit
  Scenario: A torrent's file is reported with its place in the torrent
    Given a torrent of several files downloaded by a node
    When the node reports the files it read
    Then each report names the torrent and the file's path inside it

  @downloads/hash-cache/reporting/reported @api
  Scenario: A node reports the files it read to the cloud
    Given an instance connected to a cloud account, with a node of its own or a hosted one
    When the node has read a whole file of one of its downloads
    Then the node reports the file's hashes to the hash cache itself, with a permit of the instance
    And the report counts for the instance's account

  @downloads/hash-cache/reporting/permit-names-node @api
  Scenario: A permit serves only the node it was given to
    Given a node that asked its instance for a permit to report
    When another node reports with that permit
    Then the hash cache refuses the report

  @downloads/hash-cache/reporting/permit-renewed @unit
  Scenario: A node asks for a new permit when its permit is over
    Given a node with hashes to report
    When its permit has ended or the hash cache no longer takes it
    Then the node asks its instance for a new one and reports with that

  @downloads/hash-cache/reporting/report-retried @unit
  Scenario: A report sent again is the same report
    Given a file's hashes that could not be reported because the hash cache could not be reached
    When the node sends them again
    Then they go under the same id, so they count once

  @downloads/hash-cache/reporting/report-waits @unit
  Scenario: Reports outlast the write limit and a restart
    Given a node whose reports the hash cache puts off because the account wrote too many
    When the node restarts before they may be sent
    Then it still has them, and sends them when they are accepted again

  @downloads/hash-cache/reporting/report-never-fails-download @unit
  Scenario: A report that cannot be made does not affect the download
    Given a node downloading a file
    When the file's hashes cannot be kept or reported
    Then the download finishes as it would have without the report

  @downloads/hash-cache/reporting/needs-account @api
  Scenario: An instance without a cloud account has no part in the hash cache
    Given an instance that belongs to no cloud account
    When one of its nodes takes a download
    Then the node is asked for no hashes and gets no permit to report any
    And administrators see nothing about the hash cache

  @downloads/hash-cache/reporting/turned-off @api
  Scenario: An administrator turns reporting off and on
    Given an instance that reports to the hash cache
    When an administrator turns reporting off
    Then no node is asked for hashes or permitted to report, and nodes drop the reports they still keep
    And turning it on again resumes reporting

  @downloads/hash-cache/reporting/switch-shown @web
  Scenario: Admin › Site shows the instance's part in the hash cache
    Given an instance connected to a cloud account
    When an administrator opens Admin › Site
    Then its download settings show what the hash cache saves them, what is sent, the look-ups left and a switch
    And while the switch is off the page says that the look-ups wait until it is on
    And Admin › Downloads does not show the switch
    And a change the cloud did not take leaves the switch as it was and says so

  @downloads/hash-cache/reporting/onboarding-says-so @web
  Scenario: Onboarding says what connecting an account sends
    Given an administrator setting up a new instance
    When they reach the choice of a downloader
    Then hosted download says that connecting joins the hash cache, what it saves them, what is sent and where to turn it off
