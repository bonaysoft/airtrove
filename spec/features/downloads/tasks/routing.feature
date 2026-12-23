Feature: Routing a download
  A download runs on the instance's download nodes and is stored in the storage the member asked for.
  Downloads go to the nodes in the administrator's order, and a download returns to its node after
  it restarts.

  @downloads/tasks/routing/shared-downloaders @api
  Scenario: Another administrator downloads on the shared nodes and storage without setting anything up
    Given an administrator has added a download node and a default storage
    And another administrator who has set up nothing
    When that administrator starts a download
    Then it runs on the shared node and is stored in the default storage, and every member sees the shared downloaders


  @downloads/tasks/routing/stored-where-asked @api
  Scenario: A download started for a storage runs on the node the instance picks
    Given an administrator with a storage and a download node that is online
    When an administrator starts a download for that storage, naming no node
    Then it runs on the node the instance picks and is stored in that storage
    And while no node is online it is refused, saying that none is


  @downloads/tasks/routing/none-set-up @api
  Scenario: A download is refused for want of a downloader, not of a node that is online
    Given an instance on which no downloader has been set up
    When an administrator starts a download for a storage
    Then it is refused, saying that no downloader is set up and where to add one


  @downloads/tasks/routing/none-set-up-shown @web
  Scenario: Administrators are shown where to set up a downloader before they need one
    Given an instance on which no downloader has been set up
    When an administrator searches releases by hand, or opens Downloads while it is empty
    Then the page says that nothing can be downloaded yet and links to Admin › Downloads
    And once a downloader is set up the page no longer says so


  @downloads/tasks/routing/reconnect @api
  Scenario: A download returns to its node after the node restarts
    Given a download running on a node
    When the node goes away
    Then the download keeps its recorded progress and shows no transfer speed
    When the node returns
    Then it receives the download again


  @downloads/tasks/routing/reconnect-finishes @e2e
  Scenario: A download can finish after the node restarts
    Given a download that has started transferring on a node
    When the node restarts
    Then the download finishes and is archived to storage


  @downloads/tasks/routing/restart-keeps-data @unit
  Scenario: A node stopped in the middle of a download keeps what it downloaded
    Given a download a node has partly downloaded
    When the node stops and starts again
    Then it keeps the downloaded data and checks it, instead of downloading the whole again


  @downloads/tasks/routing/routing-order @unit
  Scenario: Downloads go to the nodes in the administrator's order
    Given an administrator has ordered hosted download before a node of their own
    When a download is started without naming a node
    Then it goes to hosted download
    And while it still waits for a hosted node and the node of their own is online, it moves there
    And a download that has already started stays where it is


  @downloads/tasks/routing/refused-when-storage-full @unit
  Scenario: A download is not started when its target storage has no room for it
    Given a target storage whose known usage plus the release size exceeds its capacity
    When a download or an automatic request tries to start on that storage
    Then the download is not started and the member is told the storage is full
    And when the release size is unknown, it is refused only while the storage is already full
    And when the storage's capacity is unknown or unreadable, the download starts as usual


  @downloads/tasks/routing/slow-storage-does-not-hold-up @api
  Scenario: A drive that is slow to report its free space does not hold a download up
    Given a target cloud drive that has not reported its free space within eight seconds
    When a member adds a download to that drive
    Then the download starts as it does when the drive's capacity is unknown
    And a drive that reports in time that it is full still refuses the download


  @downloads/tasks/routing/storage-full-message @web
  Scenario: A member sees why a download or request was refused for a full storage in their language
    Given a request that could not start because its target storage is full, or a download refused on a full storage
    When the member reads the status or retries the download
    Then the refusal says the storage is full in the member's language
