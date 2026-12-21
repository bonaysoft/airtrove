Feature: Global search
  One search, reachable from every page, finds films and series, people, music and books and jumps to pages.

  @search/open-palette @web
  Scenario: The search palette opens from anywhere
    Given a user on any first-level page
    When they press the search button in the top bar, or Cmd/Ctrl+K, or the slash key
    Then the search palette opens
    And Escape closes it

  @search/palette-only @web
  Scenario: Searching is done in the search palette only
    Given a member on the music or books pages
    Then no page sends them to a search field of its own
    And an address that carries a search opens the page itself, not a results view only the address reaches

  @search/grouped-results @web
  Scenario: Results are grouped by kind with counts
    Given the search palette is open
    When the user types a query
    Then results are grouped into Film & TV, People, Music and Books
    And each scope shows its count
    And choosing a scope shows only that kind

  @search/open-result @web
  Scenario: A result or a page opens from the keyboard
    Given the search palette shows results
    When the user selects a result with the arrow keys and presses Enter
    Then its detail page opens
    And typing a page name such as Downloads and pressing Enter goes to that page

  @search/recent @web
  Scenario: Recent searches are offered before typing
    Given a user who searched before in this browser
    When they open the search palette without typing
    Then their recent searches are listed
    And choosing one searches for it again

  @search/library-state @web
  Scenario: Film and series results say whether they are in the library
    Given the search palette shows films and series
    Then each one the library holds is marked "In library"
    And each one it does not hold is marked "Not in library"

  @search/open-person @web
  Scenario: A person result opens their page
    Given the search palette shows a person
    When the user selects them and presses Enter
    Then the person's page opens

  @search/progressive-groups @web
  Scenario: Search results appear group by group
    When a member searches across every kind
    Then each kind's results appear as soon as they are found
    And a slow kind does not hold back the others

  @search/scope-only @api
  Scenario: Searching within one kind looks only there
    When a member searches within one kind
    Then only that kind is searched

  @search/release-search-admin-only @api
  Scenario: Only an administrator searches releases by hand
    Given a member who is not an administrator
    When they search the indexers for releases, open a release found by a search, or download one to a storage or to their device
    Then each is refused, and no title, book, album, song or request page offers them a release search

  @search/release-search-dialog @web
  Scenario: A release search runs and shows its results in a dialog
    Given an administrator on a title, book, album or song page
    When they search for releases
    Then a dialog opens at once and shows the search's progress, then its results, in place
    And closing the dialog ends the search, and nothing tells them of it later
    And the top bar has no search tasks button

  @search/release-search-kept @web
  Scenario: A release search keeps its results for the page it ran on
    Given an administrator on a title, book, album or song page who searched for releases and saw results
    When they leave the page and come back to search again
    Then the dialog shows the results it already had without searching again
    And it searches again only when they ask it to

  @search/matches-tab @web
  Scenario: A search puts what the rules pick before everything found
    Given an administrator searching for releases
    When the results arrive
    Then the Matches tab shows only the releases the fulfilment rules accept, in the order those rules would choose
    And the All tab shows every result, marking each one the rules turn down with its reason
    And when nothing passes the rules, the Matches tab sums up why and offers the All tab and the rules page

  @search/single-song-release-details @web
  Scenario: A single song found by a release search says where it comes from and how long it is
    Given a release search that finds one song an index serves as a file
    When the administrator reads its result
    Then it names the source the index gives, or the indexer's own name, rather than the protocol
    And it shows the song's length, and its size and date only when the index gives them, with no count of files

  @search/release-download-choices @web
  Scenario: A release is downloaded locally or stored in a chosen storage from one menu
    Given a release found by a search, and a storage
    When the administrator opens the release's Download menu
    Then it offers to download it locally, and each storage by name, and names no download node
    And downloading it locally hands the browser the torrent file, the magnet link or the release's file, and stores nothing
    And choosing a storage makes that storage the download's own
