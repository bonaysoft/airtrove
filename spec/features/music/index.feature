Feature: External music index
  @music/index/connection @web
  Scenario: An administrator checks the instance's music index
    Given the operator has configured a trusted music index and a secret
    When the administrator opens Music sources
    Then they see the connection and platform health, can enable sources and can open the index to manage accounts
    And a missing or failed connection explains what to configure without revealing secrets


  @music/index/refusal @unit
  Scenario: Only a full authorized recording is accepted
    When the music index refuses a track, offers a preview or returns an untrusted download
    Then no such file is accepted and no embedded music service is tried

  @music/index/local @api
  Scenario: A selected recording can be downloaded directly
    Given a connected music index and no available download node
    When an administrator chooses a recording for local download
    Then the full authorized file is delivered through Airtrove without a hosted download or a provider credential
