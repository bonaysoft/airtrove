Feature: Download list
  Members follow their downloads on the Downloads page, and administrators see every member's
  downloads under Admin › Downloads › Tasks.

  @downloads/list/composed @api
  Scenario: The downloads list arrives with what each download is for
    Given downloads of a film, an episode, a book, an album and a song
    When a member opens Downloads
    Then one answer of the server gives each download the title, picture and kind of the work it is for
    And the page asks nothing more for any single download

  @downloads/list/song-shown @web
  Scenario: A song's download shows the song
    Given a download of a song, for a request or from a release search
    When a member sees it on Downloads
    Then it shows the song's title, its artists and its album's cover, not the release's file name

  @downloads/list/summary-and-filters @web
  Scenario: The Downloads page sums up and filters the downloads
    Given a member with active, completed and failed downloads
    When they open Downloads
    Then the page shows how many downloads are active and the current speed
    And each state filter shows its count and narrows the list
    And clearing completed removes the completed downloads

  @downloads/list/moving-first @unit
  Scenario: Downloads that move or wait come first, and ended ones stay newest first
    Given downloads that are running, queued, completed and failed
    When a member opens Downloads, or an administrator opens the task list
    Then the running ones come first, then the queued ones, then the ended ones newest first, whether they completed or failed

  @downloads/list/both-speeds-summed @api
  Scenario: The Downloads page's summary carries the speed of downloading and of uploading
    Given a member with one download still downloading and another uploading to its storage
    When they open Downloads
    Then the page shows the combined download speed and the combined upload speed of their own downloads

  @downloads/list/every-members-downloads @api
  Scenario: Administrators see every member's downloads, with who asked for each
    Given downloads of several members on several nodes, one fulfilling another member's request
    When an administrator lists them, by state, node or requester
    Then each names its node, its requester and the request it fulfils, with how many each state holds
    And an administrator may remove another member's finished download
