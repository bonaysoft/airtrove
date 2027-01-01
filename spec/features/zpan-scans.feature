Feature: ZPan library scans

  @zpan-scans/incremental @unit
  Scenario: An incremental scan reuses the ZPan library index
    Given a ZPan library that has been scanned once
    When a member adds or updates a file in an indexed folder
    Then the next incremental scan finds the change without walking the whole drive
    And files with unchanged versions need no new identification

  @zpan-scans/rescan @unit
  Scenario: A ZPan library can be scanned without a usable change history
    Given a ZPan workspace with expired or unavailable change history
    When the administrator scans the library
    Then Airtrove walks the folders to reconcile the library
    And a requested full scan still walks the folders
