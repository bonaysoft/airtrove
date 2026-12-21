Feature: Anynab addons
  An administrator adds an Anynab addon by its URL, and Airtrove searches it for a
  work by its kind and identifiers and takes its torrents, files and cloud shares
  through the same rules, downloads and transfers as every other release.

  @indexing/anynab/added-by-url @unit
  Scenario: An addon is added by its URL and asks only for the settings it declares
    Given an addon that describes itself, its settings and the Anynab version it speaks
    When an administrator gives Airtrove the addon's URL
    Then Airtrove reads the addon's name and the settings it declares, a secret one stored encrypted
    And a URL that is not an addon, or an addon that speaks no version Airtrove speaks, is refused with a message saying so

  @indexing/anynab/addon-form @web
  Scenario: The indexer form shows the addon and its settings
    Given an administrator adding an Anynab indexer
    When they paste the addon's URL
    Then the form shows the addon's name and asks for exactly the settings it declares, a secret one masked
    And an addon that cannot be added shows why, and cannot be submitted

  @indexing/anynab/duplicate-warned @unit
  Scenario: Adding an addon twice is warned
    Given an addon already added as an indexer
    When an administrator gives the same addon's URL again, even at another address
    Then they are told the addon is already added, and under which name

  @indexing/anynab/searched-by-identity @unit
  Scenario: An automatic search asks an addon for the work by its kind and identifiers
    Given an addon that serves a kind of media and names the search fields it honours
    When a request searches for a release of that kind
    Then the addon is asked for that kind with every identifier and field of the work that it honours
    And an addon that honours only descriptive fields, such as the title and year, is asked by those, and not asked when the work has none of them
    And further pages of its answer are asked for only while the rules have not accepted a release

  @indexing/anynab/searched-by-every-name @unit
  Scenario: An automatic search names the work by every name Airtrove knows for it
    Given a work known by several names, such as a film's English and original titles
    And an addon that honours the work's name field for its kind
    When a request searches for a release of that work
    Then the addon is asked once with every name of the work in that field, the preferred name first and each name once
    And each further page of its answer is asked for with the same names
    And a release named by any of those names counts as an answer to the search
    And an addon that does not honour the name field is asked again under each other name

  @indexing/anynab/searched-manually @unit
  Scenario: A manual search names each release's indexer and the place it was found
    Given an addon whose answer comes from several places, such as a tracker and a channel, one of which failed
    When an administrator searches for releases by hand
    Then each release names the indexer it came through and the place the indexer found it, with that place's page when the indexer gives one
    And a release from an indexer that is itself the place, such as a single public site, names only the indexer
    And the places that failed while others answered are named beside the results

  @indexing/anynab/long-release-ids @unit
  Scenario: A release keeps its place in the results with an id up to the protocol's limit
    Given an addon whose releases carry ids of up to 512 characters, as the Anynab protocol allows
    When an administrator searches for releases
    Then every one of those releases is listed
    And a release the addon sends with an id beyond that limit, or otherwise malformed, is left out and counted in the search's log, so a lost answer can be traced

  @indexing/anynab/origin-shown @e2e
  Scenario: A manual search shows where each release was found and narrows by it
    Given a manual search whose results come through several indexers, some of them from several places
    When the administrator looks at the results
    Then each release shows its indexer and, after it, the place it was found
    And the name opens the release's own page at its source when it has one, or else the place's page, with no separate source-page link
    And the results can be narrowed to one indexer, or to one place within it

  @indexing/anynab/share-drives-named @web
  Scenario: A share names its drive the way its addon does
    Given an addon that declares the drives its shares can be on, each by its own identifier and name
    When a manual search lists one of its shares
    Then a share on a drive Airtrove knows is named in the member's language, and one on a drive Airtrove does not know by the addon's name for it
    And a share on a drive Airtrove does not know is listed with its link

  @indexing/anynab/releases-reach-downloads @unit
  Scenario: Each protocol of an addon's releases takes the path it takes from any indexer
    Given an addon answering with a torrent, a file, a cloud share and a protocol Airtrove does not download
    When the releases are judged and one is picked
    Then the torrent downloads on a node, the file downloads by its link and the share is transferred onto storage
    And a release of a protocol Airtrove does not download is left out

  @indexing/anynab/link-refreshed @unit
  Scenario: An expired link is asked of the addon again before it is downloaded
    Given a release whose link has expired by the time it is downloaded
    When it is handed to a download node
    Then the node is given a fresh link the addon gives for the same release
    And an addon that cannot give one again is answered with a search to run again

  @indexing/anynab/private-address-refused @unit
  Scenario: An addon cannot point a download into the private network
    Given an addon whose release links lead to a private network address
    When one of its releases is downloaded
    Then the link is refused unless the administrator marked the addon as trusted
    And the share's extraction code and the addon's secret settings never appear in the logs

  @indexing/anynab/retry-after-honoured @api
  Scenario: A busy addon's wait sets when its indexer is asked again
    Given an Anynab addon that is busy and asks to be retried after a time
    When the indexer records the failed attempt
    Then it is asked again when the addon asked, up to the longest cooldown
    And a busy answer that names no usable wait, or another failure, keeps the usual growing wait

  @indexing/anynab/built-in-addons @unit
  Scenario: The public sites Airtrove reaches itself are addons inside it
    Given an indexer of YTS, Torrents-CSV, SubsPlease or Knaben, including one added before they were addons
    When it is searched or checked
    Then the site answers as an Anynab addon that runs inside Airtrove, without a request to Airtrove itself
    And its releases are read the way an added addon's are, and it serves the kinds it served and keeps its settings

  @indexing/anynab/nabmux-moved @unit
  Scenario: A NabMux added as a Torznab indexer moves to Anynab
    Given a NabMux instance added as a Torznab indexer, which serves files and cloud shares only over Anynab at its own address
    When Airtrove next checks its indexers
    Then the indexer becomes an Anynab indexer at the same address, keeping its name, key, order, switch and history
    And its torrents, files and cloud shares reach requests again
    And a Torznab indexer whose address serves no Anynab addon is left as it is
