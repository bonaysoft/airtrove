Feature: Fetching releases
  A chosen release is fetched as a torrent or a file, and one that cannot be
  fetched is passed over for the next.

  @indexing/releases/http-release @unit
  Scenario: A release served as a file at a web link is fetched without seeders
    Given an indexer that offers releases as files to download over HTTP, with no magnet and no seeders
    When the rules choose a release
    Then such a release is acceptable without seeders, graded by the format or quality its title names, and still matched by its title
    And it is downloaded from its link on a download node
    And a release whose files were refused is not chosen again

  @indexing/releases/torrent-link-release @unit
  Scenario: The best acceptable torrent can be offered as a file link
    Given an indexer offers the best-seeded acceptable copy through a torrent file link
    When an approved request is fulfilled
    Then the download node receives a magnet for that copy

  @indexing/releases/torrent-link-refused @unit
  Scenario: A torrent file link that cannot be resolved is passed over
    Given the best acceptable copy has a torrent file link the indexer will not serve
    When an approved request is fulfilled
    Then fulfilment records why the copy was passed over and takes the next acceptable copy

  @indexing/releases/http-release-refused @unit
  Scenario: A file release its source will not serve is passed over for the next one
    Given a file release whose source refuses to serve it, as an index does for a song its account may not fetch
    When a download node asks for the file
    Then the download fails with the reason the source gives
    And the request takes another release instead of choosing that one again

  @indexing/releases/http-release-passing-failure @unit
  Scenario: A file release whose download failed for a passing reason is searched again later
    Given a file release whose download failed for a passing reason, as an index does when it is briefly down, its link expired, or the stream broke
    When a download node reports the failure
    Then the request schedules another search later, honouring the source's Retry-After when it gives one
    And a release whose files were refused is still passed over for the next one at once

  @indexing/releases/stalled-release-passed-over @unit
  Scenario: A torrent that stalled is passed over for the next copy
    Given a film, series, music or book request whose torrent download failed because the torrent stalled
    When the request is fulfilled again
    Then it takes another acceptable copy instead of choosing the stalled torrent again

  @indexing/releases/refused-video-release-passed-over @unit
  Scenario: A film or series release whose files were refused is passed over
    Given a film or series request whose download failed because none of its files matched the work
    When the request is fulfilled again
    Then it takes another acceptable release instead of the refused one
    And when no other acceptable release exists the request waits for its next search instead of downloading the refused one again

  @indexing/releases/refusal-expires @unit
  Scenario: A refused or stalled release is passed over for a week, not for good
    Given a request whose download of a release failed because its files were refused, its source refused it or its torrent stalled
    When the request is fulfilled again a week or more after that failure
    Then the release is judged again like any other, so a release refused by a mistake since fixed can be taken

  @indexing/releases/fake-release-passed-over @unit
  Scenario: A release found to be a fake is never chosen for that film again
    Given a torrent, file or share refused because its video runs far shorter than the film
    When any request for that film is fulfilled, however much later
    Then the release is passed over, even when the failed download was deleted
    And it can still be chosen for another film
    And once an administrator stores it anyway it is judged like any other release again

  @indexing/releases/fake-release-marked @api
  Scenario: A release found to be a fake is marked in a search by hand
    Given a release refused because its video runs far shorter than the film
    When an administrator searches that film by hand
    Then the release is marked as probably a fake, with how long the file and the film run
    And it can still be chosen

  @indexing/releases/fake-release-listed-last @web
  Scenario: A search by hand does not recommend a known fake
    Given a search by hand whose best release by the rules is marked as probably a fake
    When its results are listed by the rules or by best match
    Then the fake comes after every other release and is not labelled as recommended

  @indexing/releases/fake-share-chosen-again @api
  Scenario: A share marked as a fake is stored when an administrator chooses it all the same
    Given a share marked in a search by hand as probably a fake of the film
    When an administrator chooses that share for the film
    Then it is stored whatever its length, and it is no longer marked as a fake

  @indexing/releases/http-release-to-device @unit
  Scenario: A release served as a file downloads to the device through Airtrove
    Given a release an indexer serves as a file at a web link
    When an administrator downloads it to their device from the release search
    Then the browser gets the file through Airtrove's own link, named by the name the index gives it
    And the index's link and key never reach the browser

  @indexing/releases/http-release-keyed @unit
  Scenario: A file served by an indexer that needs its key is fetched with the key
    Given an indexer whose file links need its key, serving a release as a file
    When the release is downloaded on a download node or to a device
    Then the file is asked for with the indexer's key, as a torrent file from it is
    And the key is not in the release search's results
