Feature: Showing a download
  A download shows its release, transfer, storage and files, its status in the member's language,
  and the title it was started for.

  @downloads/tasks/showing/status-language @web
  Scenario: A member can read every download status in their language
    Given a download in any status
    When the member reads its status
    Then the status uses the member's selected language


  @downloads/tasks/showing/details @web
  Scenario: A download's details show its release, transfer, storage and files
    Given running and failed downloads under Admin › Downloads › Tasks
    When an administrator opens one
    Then it shows the release name, its pieces, source, node, transfer speeds, where it is stored and its files
    And they can cancel a running or queued download from there


  @downloads/tasks/showing/started-from-stremio-shows-title @unit
  Scenario: A download started from Stremio shows its title
    Given a film or an episode downloading because it was played in Stremio, with no request
    When an administrator opens Admin › Downloads › Tasks
    Then the download shows the title's name, poster and season as a requested one does, and its episode can be watched while it downloads


  @downloads/tasks/showing/live-peers-and-files @e2e
  Scenario: A running download shows its connections, peers and each file's progress
    Given a torrent downloading on a node of the instance
    When an administrator opens it under Admin › Downloads › Tasks
    Then it shows its connections and seeders, each peer's address, client, speeds and progress, and how much of each file is downloaded

  @downloads/tasks/showing/stored-details-when-node-unreachable @api
  Scenario: A download shows what the instance stored while its node cannot answer
    Given a running download on a node that is offline, or on an older version that cannot answer
    When an administrator opens it under Admin › Downloads › Tasks
    Then it shows its release, transfer and files as the instance stored them, without the live peers
