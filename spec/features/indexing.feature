Feature: Indexing
  Administrators connect indexers and decide which release fulfils a
  request (rules), one paragraph per media kind.

  @indexing/none-by-default @api
  Scenario: A new instance searches no indexer until an administrator adds one
    Given a freshly installed instance
    When an administrator searches for releases
    Then there is no indexer to search, and they are pointed to Admin › Indexing to add one
    And once they add Knaben, searches use it, and a failing or busy Knaben returns no releases instead of an error

  @indexing/music-format-by-depth @unit
  Scenario: A lossless release named only by its bit depth and sample rate is graded lossless
    Given album releases named only by a bit depth and a sample rate, such as 24bit/96kHz or 16bit/44.1kHz
    When the rules grade each release's format
    Then such a release is graded lossless like one named FLAC, ALAC, lossless or 无损
    And a release that names a lossy format beside the figure, such as MP3, AAC or 320k, is graded by that lossy format

  @indexing/rules-pick @unit
  Scenario: The rules choose the best acceptable release
    Given releases of different tiers, seeders, sizes and names
    When the rules choose for a film, a season, an album and a book
    Then the first wanted tier with an acceptable release wins, and within a tier the one a browser can play comes first
    And releases with too few seeders, too large, of an unwanted tier or with an excluded word are never chosen
    And a release whose name gives no quality is turned down as of unknown quality, not as an unwanted one

  @indexing/release-of-title @unit
  Scenario: Only a release of the wanted title is chosen
    Given releases that name the film, the same name in another year, another film and a collection
    When the rules choose for the film
    Then only a release whose reported id is the film's, or that names one of its titles and its year (or one either side), is chosen

  @indexing/search-english-first @unit
  Scenario: A film or episode is searched by its English title first
    Given an instance that reads metadata in Chinese
    When a request or Stremio searches for a film or an episode
    Then the indexers are searched by the English title first and by the Chinese title only when that finds nothing acceptable
    And an episode is searched by its number first and by its season pack next, the pack judged by the size of one episode

  @indexing/rules-save @web
  Scenario: A rule change is kept only when the administrator saves it
    Given the Rules tab showing the rules as saved
    When the administrator changes a rule
    Then nothing is saved yet, and the tab says there are unsaved changes
    And discarding puts every rule back
    And saving keeps the change

  @indexing/knaben-form @web
  Scenario: Adding a public indexer offers its default address
    Given an instance with no indexers
    When an administrator chooses Knaben, YTS, TorrentsCSV or SubsPlease in the add form
    Then the form fills in the selected indexer's default address
    And the indexer is created only when the administrator submits the form

  @indexing/public-sources @api
  Scenario: Configured public indexers provide releases to the normal search flow
    Given an administrator added YTS, TorrentsCSV and SubsPlease
    When a member searches for releases
    Then search returns each source's downloadable releases in the same format
    And the administrator can check each indexer's connection

  @indexing/torznab-form @web
  Scenario: Jackett is set up as a Torznab indexer
    Given an administrator adding an indexer
    When they open the type menu
    Then Knaben, YTS, TorrentsCSV and SubsPlease come first, followed by Prowlarr and Torznab
    And choosing Torznab fills in Jackett's address for all its indexers
    And editing a Jackett indexer saved before keeps its address and key

  @indexing/indexer-health @web
  Scenario: Each indexer shows its health history and activity
    Given indexers with a day of health probes and a week of searches
    When an administrator opens the Indexers tab
    Then each indexer shows its probes as ticks, its state and its weekly stats

  @indexing/search-by-use @unit
  Scenario: A release search asks only the indexers used for its kind
    Given an indexer used for music only, and one used for films and series only
    When an administrator searches releases by hand for a film
    Then only the indexer used for films and series is searched
    And a search for an album or a song asks only the indexer used for music

  @indexing/indexer-activity @unit
  Scenario: Health probes and searches are recorded per indexer
    Given enabled indexers, one failing
    When they are probed and searched for a request
    Then each probe and search is kept, with the failing one marked since it started failing

  @indexing/rules-shared-and-per-kind @web
  Scenario: Retrying and upgrading are shared, each ceiling belongs to its kind
    Given an instance's fulfilment rules
    When an administrator opens the Rules tab or saves a change
    Then retrying a search and allowing upgrades are one setting for films, music and books
    And the upgrade ceiling is set per kind: a quality for films, a format for music, an ebook format and an audiobook format for books
    And rules saved in the older shape still read back with the settings they held

  @indexing/torznab @unit
  Scenario: Jackett and Torznab indexers are searched over Torznab
    Given a Torznab indexer
    When it is searched
    Then each result becomes a release with its seeders, size and magnet link, and the indexer's key is never in a link
    And a result the indexer marks as an HTTP download becomes a file release with its download link
    And a result's reported file name is kept beside its title, so its quality is read from either

  @indexing/http-release @unit
  Scenario: A release served as a file at a web link is fetched without seeders
    Given an indexer that offers releases as files to download over HTTP, with no magnet and no seeders
    When the rules choose a release
    Then such a release is acceptable without seeders, graded by the format or quality its title names, and still matched by its title
    And it is downloaded from its link on a download node
    And a release whose files were refused is not chosen again

  @indexing/torrent-link-release @unit
  Scenario: The best acceptable torrent can be offered as a file link
    Given an indexer offers the best-seeded acceptable copy through a torrent file link
    When an approved request is fulfilled
    Then the download node receives a magnet for that copy

  @indexing/torrent-link-refused @unit
  Scenario: A torrent file link that cannot be resolved is passed over
    Given the best acceptable copy has a torrent file link the indexer will not serve
    When an approved request is fulfilled
    Then fulfilment records why the copy was passed over and takes the next acceptable copy

  @indexing/http-release-refused @unit
  Scenario: A file release its source will not serve is passed over for the next one
    Given a file release whose source refuses to serve it, as an index does for a song its account may not fetch
    When a download node asks for the file
    Then the download fails with the reason the source gives
    And the request takes another release instead of choosing that one again

  @indexing/http-release-passing-failure @unit
  Scenario: A file release whose download failed for a passing reason is searched again later
    Given a file release whose download failed for a passing reason, as an index does when it is briefly down, its link expired, or the stream broke
    When a download node reports the failure
    Then the request schedules another search later, honouring the source's Retry-After when it gives one
    And a release whose files were refused is still passed over for the next one at once

  @indexing/stalled-release-passed-over @unit
  Scenario: A torrent that stalled is passed over for the next copy
    Given a film, series, music or book request whose torrent download failed because the torrent stalled
    When the request is fulfilled again
    Then it takes another acceptable copy instead of choosing the stalled torrent again

  @indexing/file-index-serves-songs @api
  Scenario: An index added as a Torznab indexer serves songs as file downloads
    Given an index of songs, added on Indexers as a Torznab indexer, that lists each song once per format as a file to download
    When a member's song request is fulfilled
    Then the indexer is searched for the song, the best format the rules want is picked without seeders
    And a download node is given the file's link to download, with no magnet

  @indexing/http-release-to-device @unit
  Scenario: A release served as a file downloads to the device through Airtrove
    Given a release an indexer serves as a file at a web link
    When an administrator downloads it to their device from the release search
    Then the browser gets the file through Airtrove's own link, named by the name the index gives it
    And the index's link and key never reach the browser

  @indexing/http-release-keyed @unit
  Scenario: A file served by an indexer that needs its key is fetched with the key
    Given a Torznab indexer whose links need its key, serving a release as a file
    When the release is downloaded on a download node or to a device
    Then the file is asked for with the indexer's key, as a torrent file from it is
    And the key is not in the release search's results

  @indexing/intent @unit
  Scenario: Send the requested release kind to a capable indexer
    Given a film, episode, season, album, song, ebook or audiobook request
    When the search reaches a Torznab indexer
    Then a capable service receives the specific kind without an equivalent broad retry
    And other indexers retain their compatible search format

  @indexing/batches @unit
  Scenario: Search further only while a suitable release is missing
    Given an indexer offering batches of sources
    When rules choose a suitable release
    Then later batches are skipped and otherwise the search continues

  @indexing/manual-once @web
  Scenario: A manual resource search does not repeat an empty query
    Given the server has tried the compatible formats for a song query
    When no release matches
    Then the search dialog finishes without submitting the same query again

  @indexing/automatic-order @unit
  Scenario: Automatically search suitable indexers together before general alternatives
    Given enabled specialist, routing-aware and general indexers in any saved priority order
    When an automatic request needs a release
    Then suitable precise sources are searched before general alternatives and peers are contacted concurrently
    And the rules choose across the group before further searches, continuing only when necessary
    And a failing source cannot hide another source's suitable result

  @indexing/automatic-capabilities @unit
  Scenario: Avoid services that cannot supply the target
    Given an indexer advertising the release kinds it can serve
    When a member searches manually or automatically
    Then searches use its current capabilities and omit unsupported sources
    And a manual search includes all eligible indexers

  @indexing/capabilities-every-indexer @unit
  Scenario: Every indexer reports the kinds it serves
    Given a Torznab indexer with the routing extension, a Torznab indexer with only standard capabilities, a Prowlarr indexer and a built-in public indexer
    When their capabilities are read
    Then each reports the kinds it serves, from its routing extension, its standard capabilities, its configured sites or its known catalogue
    And automatic and manual searches go only to indexers that serve the wanted kind

  @indexing/capabilities-shown @web
  Scenario: The Indexers page shows what each indexer serves
    Given enabled indexers
    When an administrator opens Indexers
    Then each indexer shows the media kinds it serves
    And an indexer whose capabilities could not be read says so

  @indexing/automatic-form @web
  Scenario: Connect an indexer without deciding search order
    Given an administrator adding or editing an indexer
    When they set the connection and enable it
    Then the indexer needs no priority or media usage choices
    And health and activity remain visible

  @indexing/recovery @unit
  Scenario: Unavailable indexers recover automatically
    Given an indexer has failed repeatedly
    When searches or background checks run
    Then a cooling indexer is skipped without delaying healthy alternatives
    And one probe after cooldown can restore it, while another failure lengthens the wait
    And empty results count as a successful response

  @indexing/probe-lease @api
  Scenario: Recovery is shared between workers
    Given an indexer whose cooldown has ended
    When two workers attempt to probe it
    Then only one obtains the probe and a later configuration change invalidates its result
