Feature: Searching indexers
  A release search asks the indexers that can serve it, in the order and with the
  titles most likely to find an acceptable release.

  @indexing/search/search-english-first @unit
  Scenario: A film or episode is searched by its English title first
    Given an instance that reads metadata in Chinese
    When a request or Stremio searches for a film or an episode
    Then the indexers are searched by the English title first and by the Chinese title only when that finds nothing acceptable
    And an episode is searched by its number first and by its season pack next, the pack judged by the size of one episode

  @indexing/search/search-by-use @unit
  Scenario: A release search asks only the indexers used for its kind
    Given an indexer used for music only, and one used for films and series only
    When an administrator searches releases by hand for a film
    Then only the indexer used for films and series is searched
    And a search for an album or a song asks only the indexer used for music

  @indexing/search/ignored-query-dropped @unit
  Scenario: An indexer that answered without searching the query finds nothing
    Given an indexer that answers a book search with its newest releases, beside one that answers with the book
    When a release search for the book runs, by hand or for a request
    Then only the releases of the source that named the book are offered or counted as found
    And a source most of whose releases name no word of the query is passed over and logged

  @indexing/search/intent @unit
  Scenario: Send the requested release kind to a capable indexer
    Given a film, episode, season, album, song, ebook or audiobook request
    When the search reaches the indexers
    Then an Anynab addon receives the specific kind without an equivalent broad retry
    And a Torznab indexer receives its compatible search format, with no extension of Torznab

  @indexing/search/batches @unit
  Scenario: Search further only while a suitable release is missing
    Given an indexer offering batches of sources
    When rules choose a suitable release
    Then later batches are skipped and otherwise the search continues

  @indexing/search/manual-once @web
  Scenario: A manual resource search does not repeat an empty query
    Given the server has tried the compatible formats for a song query
    When no release matches
    Then the search dialog finishes without submitting the same query again

  @indexing/search/automatic-order @unit
  Scenario: Automatically search suitable indexers together before general alternatives
    Given enabled specialist, routing-aware and general indexers in any saved priority order
    When an automatic request needs a release
    Then suitable precise sources are searched before general alternatives and peers are contacted concurrently
    And the rules choose across the group before further searches, continuing only when necessary
    And a failing source cannot hide another source's suitable result

  @indexing/search/automatic-capabilities @unit
  Scenario: Avoid services that cannot supply the target
    Given an indexer advertising the release kinds it can serve
    When a member searches manually or automatically
    Then searches use its current capabilities and omit unsupported sources
    And a manual search includes all eligible indexers

  @indexing/search/manual-streamed @web
  Scenario: A search by hand shows each indexer's releases as they arrive
    Given an administrator searching releases by hand, with indexers that answer at different speeds
    When the search runs
    Then each indexer's releases appear as soon as it answers, without waiting for the slowest
    And the search shows how many indexers are still searching until all have answered
    And sources that failed are named as they fail

  @indexing/search/manual-all-at-once @unit
  Scenario: A search by hand asks every eligible indexer at once
    Given eligible indexers in several priority groups and a work known by several names
    When an administrator searches by hand
    Then every group and every name is searched at the same time rather than one after another
    And each indexer still reads its further pages one after another, each page shown when it arrives
    And an automatic search keeps its priority order and stops once the rules accept a release
