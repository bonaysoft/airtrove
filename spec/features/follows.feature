Feature: Follows
  Following is a subscription to whoever or whatever brings new works: an artist, an author or a
  series. One Follow control does it on each of their pages, and each kind's Saved tab lists what
  the member follows. A follow either tells the member of new works or requests them.

  @follows/choice @web
  Scenario: Follow on an artist, author or series page tells of new works or requests them
    Given a member on an artist's, an author's or an airing series' page they do not follow
    When they choose Follow (关注 for an artist or author, 追更 for a series)
    Then being told of new works is chosen, and requesting them can be chosen instead
    And the follow requests nothing on its own: the earlier works are requested from the page's Request
    And once followed, Follow shows that it is followed and how, and can change that or stop following
    And a series that has ended offers no Follow, and no page creates a request for an artist or an author

  @follows/saved @web
  Scenario: Each kind's Saved tab lists its follows with their new works
    Given a member follows series, artists and authors, some with new works
    When they open the Saved tab of Films & Series, Music or Books and choose its follows
    Then each follow of that kind is listed with how many new works a follow that tells has, or what a requesting follow gets
    And each opens its page, and opening it clears its new works
    And each can be changed or stopped from the list

  @follows/artist-new-albums @unit
  Scenario: A followed artist's new albums are told of, or requested
    Given a member follows an artist, to be told of new albums or to have them requested
    When the follow is checked, once a day
    Then each album and EP released from the day of the follow is new, and a follow that tells tells the member of them in one message
    And an automatic follow requests each of them as the member, as the member's own requests are: waiting for approval unless the member's requests start at once
    And with every album asked for, their earlier albums are requested as well
    And an album the member asked for before, the library holds, someone already requested or that is never got is not requested
    And when the member's weekly quota is used up, the rest are requested at a later check
    And the follow's requests mark nothing on the member's list

  @follows/author-new-books @unit
  Scenario: A followed author's new books are told of, or requested
    Given a member follows an author, to be told of new books or to have them requested
    When the follow is checked, once a day
    Then each work first published in the year of the follow or later that was not out at the follow's first check is new
    And a follow that tells tells the member of the new books in one message
    And an automatic follow requests each new book whole as the member, under approval and the weekly quota, and tells the member of each one it requested
    And with every book asked for, their earlier works are requested as well
    And a work the member asked for before, or the library holds in any format, is not requested again

  @follows/series-new-seasons @unit
  Scenario: A followed series' new season is told of, or requested
    Given a member follows a series whose aired seasons the follow knows
    When a later season begins airing and the follow is checked
    Then an automatic follow requests that season as the member
    And a follow that tells counts it as new and tells the member once

  @follows/unfollow-withdraws-requests @unit
  Scenario: Stopping a follow withdraws its requests that are not downloading
    Given an automatic follow whose requests wait for approval, wait for a release, download or are done
    When the member stops following
    Then the requests that have not started downloading are withdrawn
    And those downloading or done stay

  @follows/stop-says-requests @web
  Scenario: Stopping a follow says what happens to its requests
    Given a member who follows an artist, an author or a series
    When they open Follow to stop following
    Then beside stopping it says that the requests it made that have not started downloading are withdrawn, unless another of their follows or lists also asks for them
