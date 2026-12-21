Feature: Indexers
  Administrators connect indexers, see how each is doing, and the indexers
  recover on their own.

  @indexing/indexers/none-by-default @api
  Scenario: A new instance searches no indexer until an administrator adds one
    Given a freshly installed instance
    When an administrator searches for releases
    Then there is no indexer to search, and they are pointed to Admin › Indexing to add one
    And once they add Knaben, searches use it, and a failing or busy Knaben returns no releases instead of an error

  @indexing/indexers/knaben-form @web
  Scenario: Adding a public indexer offers its default address
    Given an instance with no indexers
    When an administrator chooses Knaben, YTS, TorrentsCSV or SubsPlease in the add form
    Then the form fills in the selected indexer's default address
    And the indexer is created only when the administrator submits the form

  @indexing/indexers/public-sources @api
  Scenario: Configured public indexers provide releases to the normal search flow
    Given an administrator added YTS, TorrentsCSV and SubsPlease
    When a member searches for releases
    Then search returns each source's downloadable releases in the same format
    And the administrator can check each indexer's connection

  @indexing/indexers/torznab-form @web
  Scenario: Jackett is set up as a Torznab indexer
    Given an administrator adding an indexer
    When they open the type menu
    Then Knaben, YTS, TorrentsCSV and SubsPlease come first, followed by Prowlarr and Torznab
    And choosing Torznab fills in Jackett's address for all its indexers
    And editing a Jackett indexer saved before keeps its address and key

  @indexing/indexers/indexer-health @web
  Scenario: Each indexer shows its health history and activity
    Given indexers with a day of health probes and a week of searches
    When an administrator opens the Indexers tab
    Then each indexer shows its probes as ticks, its state and its weekly stats

  @indexing/indexers/indexer-activity @unit
  Scenario: Health probes and searches are recorded per indexer
    Given enabled indexers, one failing
    When they are probed and searched for a request
    Then each probe and search is kept, with the failing one marked since it started failing

  @indexing/indexers/torznab @unit
  Scenario: Jackett and Torznab indexers are searched over Torznab
    Given a Torznab indexer
    When it is searched
    Then each result becomes a release with its seeders, size and magnet link, and the indexer's key is never in a link
    And a result the indexer marks as an HTTP download becomes a file release with its download link
    And a result's reported file name is kept beside its title, so its quality is read from either

  @indexing/indexers/newznab @api
  Scenario: A Usenet indexer is added by its address and API key
    Given an administrator adding a Newznab indexer with its address and API key
    When its connection is tested
    Then the test reads the indexer's capabilities and passes
    And a wrong key fails the test with the indexer's own message

  @indexing/indexers/newznab-form @web
  Scenario: The indexer form offers Newznab with an address and an API key
    Given an administrator adding an indexer
    When they choose Newznab
    Then the form asks for the indexer's address and API key, and fills in no address of its own

  @indexing/indexers/usenet-releases-read @unit
  Scenario: Usenet results are read as Usenet releases
    Given a Newznab indexer, or an Anynab addon, answering with Usenet results
    When it is searched
    Then each result becomes a Usenet release with its size, date, grabs, group and poster
    And the indexer's key is never in a link

  @indexing/indexers/usenet-releases-shown @api
  Scenario: A manual search lists Usenet releases without a download
    Given a Newznab indexer beside a torrent indexer
    When an administrator searches for releases by hand
    Then the Usenet releases are listed beside the torrents with their size, date, grabs and group, marked as Usenet
    And none of them carries a reference to download it

  @indexing/indexers/usenet-release-row @web
  Scenario: A Usenet release says it cannot be downloaded
    Given a manual search that found a Usenet release
    When an administrator looks at all the releases found
    Then the release shows its grabs and group and is marked as Usenet
    And its download button is disabled, saying Usenet cannot be downloaded yet

  @indexing/indexers/usenet-found-by-hand @e2e
  Scenario: An administrator adds a Usenet indexer and finds its releases by hand
    Given an instance with a torrent indexer
    When an administrator adds a Newznab indexer with its key, checks its connection and searches a book's releases by hand
    Then the indexer is online, and its Usenet release is listed beside the torrent with its grabs and group
    And only the torrent can be downloaded

  @indexing/indexers/usenet-never-picked @unit
  Scenario: Automatic fulfilment passes over Usenet releases
    Given a search that found a Usenet release ranked above a torrent
    When the rules judge the releases and one is picked
    Then the Usenet release is turned down as one Airtrove cannot download, and the torrent is picked
    And no storage is offered to take the Usenet release in

  @indexing/indexers/file-index-serves-songs @api
  Scenario: An index added as a Torznab indexer serves songs as file downloads
    Given an index of songs, added on Indexers as a Torznab indexer, that lists each song once per format as a file to download
    When a member's song request is fulfilled
    Then the indexer is searched for the song, the best format the rules want is picked without seeders
    And a download node is given the file's link to download, with no magnet

  @indexing/indexers/capabilities-every-indexer @unit
  Scenario: Every indexer reports the kinds it serves
    Given a Torznab indexer with the routing extension, a Torznab indexer with only standard capabilities, a Prowlarr indexer and a built-in public indexer
    When their capabilities are read
    Then each reports the kinds it serves, from its routing extension, its standard capabilities, its configured sites or its known catalogue
    And automatic and manual searches go only to indexers that serve the wanted kind

  @indexing/indexers/capabilities-shown @web
  Scenario: The Indexers page shows what each indexer serves
    Given enabled indexers
    When an administrator opens Indexers
    Then each indexer shows the media kinds it serves
    And an indexer whose capabilities could not be read says so

  @indexing/indexers/automatic-form @web
  Scenario: Connect an indexer without deciding search order
    Given an administrator adding or editing an indexer
    When they set the connection and enable it
    Then the indexer needs no priority or media usage choices
    And health and activity remain visible

  @indexing/indexers/recovery @unit
  Scenario: Unavailable indexers recover automatically
    Given an indexer has failed repeatedly
    When searches or background checks run
    Then a cooling indexer is skipped without delaying healthy alternatives
    And one probe after cooldown can restore it, while another failure lengthens the wait
    And empty results count as a successful response

  @indexing/indexers/probe-lease @api
  Scenario: Recovery is shared between workers
    Given an indexer whose cooldown has ended
    When two workers attempt to probe it
    Then only one obtains the probe and a later configuration change invalidates its result
