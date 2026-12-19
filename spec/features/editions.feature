Feature: Editions
  Community is free; Plus raises its caps; Pro lifts them and adds weekly quotas, automatic upgrades,
  several versions of a title, machine-translated subtitles and email invitations. What each edition
  allows is configuration in the cloud, which signs it; the instance verifies that signature before it
  enforces anything, and offers every edition above the one it holds.

  @editions/community-limit @unit
  Scenario: An edition refuses one more item past a cap, and what exists keeps working
    Given an instance at a cap its verified rules set
    When an administrator adds another of any of them
    Then the action is refused as needing a higher edition
    And the existing storage, node, members, indexer and channel keep working and can still be changed
    And without rules Community allows two storages, two download nodes, two indexers, two notification channels and five members
    And no edition caps how many lists are followed

  @editions/verified-rules @unit
  Scenario: The caps and the features come from the rules the cloud signs
    Given a connected instance
    When it syncs, licensed or not
    Then the rules name its baseline, every edition with the caps and features each grants, and the edition its license holds
    And a document whose signature fails, that names another instance or product line, or that has expired grants nothing
    And an instance that verifies no rules keeps Community's caps and the features the pro entitlement names

  @editions/pro-required-dialog @web
  Scenario: A refusal offers every edition above the one held
    Given a Community instance at its storage limit
    When an administrator chooses Add storage
    Then each paid edition is offered with what it allows and where to buy it
    And a Plus instance at its cap is offered Pro alone
    And the page itself carries no edition's mark

  @editions/upgrade-choices @web
  Scenario: Admin › Site offers the editions above the one held
    Given an instance holding an edition
    When an administrator opens Admin › Site
    Then the editions above it are offered, each with what it allows and where to buy it
    And an instance holding the highest edition is offered none

  @editions/pro-features @unit
  Scenario: Pro-only features are refused on an edition that does not grant them
    Given an instance whose rules grant no Pro feature
    When an administrator sets a weekly quota, turns on automatic upgrades or turns on machine-translated subtitles
    Then each is refused as needing a higher edition
    And upgrades and machine translations turned on before the license ended do not run

  @editions/pro-from-sync @api
  Scenario: A license bought in the cloud unlocks at the next sync
    Given an instance connected to the cloud
    When Pro is bought for the instance in the cloud and the instance syncs
    Then the instance is Pro without a redeploy, and no cap binds it

  @editions/plus-from-sync @api
  Scenario: A Plus instance reads as Plus
    Given a Community instance connected to the cloud
    When Plus is bought for it and the instance syncs
    Then it shows the Plus edition with the caps Plus sets, keeps the Pro-only features refused, and is offered Pro

  @editions/license-page @web
  Scenario: Admin › Site shows the edition, its usage and the editions above it
    Given an instance holding an edition
    When an administrator opens Admin › Site
    Then each limit shows its usage against the cap that edition sets, or without a cap
    And a paid edition shows its badge and certificate, bought in the cloud with no licence code to enter

  @editions/members-count @web
  Scenario: The member count shows the cap the edition sets
    Given a Community instance with three members
    When an administrator opens Users
    Then the count reads "3 / 5", and without a cap it reads only the number

  @editions/license-certificate-card @web
  Scenario: Admin › Site opens the synced license certificate as a flippable card
    Given an installed instance whose license sync carried a certificate image
    When an administrator opens Admin › Site and chooses View certificate
    Then the synced certificate image opens in a modal card that can be flipped and closed
    And when no certificate image is synced, the View certificate button is not shown
