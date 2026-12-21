Feature: Release rules
  Administrators decide which release fulfils a request (rules), one paragraph per
  media kind, and the rules choose by them.

  @indexing/rules/music-format-by-depth @unit
  Scenario: A lossless release named only by its bit depth and sample rate is graded lossless
    Given album releases named only by a bit depth and a sample rate, such as 24bit/96kHz or 16bit/44.1kHz
    When the rules grade each release's format
    Then such a release is graded lossless like one named FLAC, ALAC, lossless or 无损
    And a release that names a lossy format beside the figure, such as MP3, AAC or 320k, is graded by that lossy format

  @indexing/rules/rules-pick @unit
  Scenario: The rules choose the best acceptable release
    Given releases of different tiers, seeders, sizes and names
    When the rules choose for a film, a season, an album and a book
    Then the first wanted tier with an acceptable release wins
    And within a tier a release of recommended source quality comes before one of lower or unknown source quality, and then the one a browser can play comes first
    And releases with too few seeders, too large, of an unwanted tier or with an excluded word are never chosen
    And a release whose name gives no quality is turned down as of unknown quality, not as an unwanted one

  @indexing/rules/release-of-title @unit
  Scenario: Only a release of the wanted title is chosen
    Given releases that name the film, the same name in another year, another film and a collection
    When the rules choose for the film
    Then only a release whose reported id is the film's, or that names one of its titles and its year (or one either side), is chosen

  @indexing/rules/film-release-names-the-work @unit
  Scenario: A release of another work that mentions the film's title is not taken
    Given a film request for Star Wars (1977)
    When the indexers return The Star Wars Holiday Special (1978), a RiffTrax edition of a Star Wars film and Star.Wars.1977.1080p.BluRay
    Then only Star.Wars.1977.1080p.BluRay is accepted
    And the others are rejected as a wrong title or a wrong version

  @indexing/rules/rules-save @web
  Scenario: A rule change is kept only when the administrator saves it
    Given the Rules tab showing the rules as saved
    When the administrator changes a rule
    Then nothing is saved yet, and the tab says there are unsaved changes
    And discarding puts every rule back
    And saving keeps the change

  @indexing/rules/rules-shared-and-per-kind @web
  Scenario: Retrying and upgrading are shared, each ceiling belongs to its kind
    Given an instance's fulfilment rules
    When an administrator opens the Rules tab or saves a change
    Then retrying a search and allowing upgrades are one setting for films, music and books
    And the upgrade ceiling is set per kind: a quality for films, a format for music, an ebook format and an audiobook format for books
    And rules saved in the older shape still read back with the settings they held
