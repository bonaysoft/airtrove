Feature: External music index
  @music/index/connection @web
  Scenario: An administrator checks the instance's music index
    Given the operator has configured a trusted music index and a secret
    When the administrator opens Music sources
    Then they see the connection and platform health, can enable sources and can open the index to manage accounts
    And a missing or failed connection explains what to configure without revealing secrets

  @music/index/transfer @unit
  Scenario: Existing music accounts move once without losing a library
    Given an instance with encrypted music accounts and an operator-trusted migration destination
    When the instance starts processing its scheduled work
    Then each usable account is transferred once and used remotely only after its identity matches
    And a failed or conflicting transfer keeps the original intact for retry or rollback
    And no browser setting or redirect can receive credentials

  @music/index/import @api
  Scenario: Connected sources continue serving the library
    Given an account managed at the music index
    When a member imports a profile and syncs its playlists
    Then the original songs, their identifiers and their availability are retained

  @music/index/search @e2e
  Scenario: An administrator gets a specific recording by name
    Given a connected music index and a download node with storage
    When an administrator searches by song name in Music sources and requests one recording
    Then the chosen full recording goes through the normal request, download, tagging and library filing flow

  @music/index/refusal @unit
  Scenario: Only a full authorized recording is accepted
    When the music index refuses a track, offers a preview or returns an untrusted download
    Then no such file is accepted and no embedded music service is tried

  @music/index/local @api
  Scenario: A selected recording can be downloaded directly
    Given a connected music index and no available download node
    When an administrator chooses a recording for local download
    Then the full authorized file is delivered through Airtrove without a hosted download or a provider credential
