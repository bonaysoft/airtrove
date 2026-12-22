Feature: Discovering books
  Books → Discover shows Open Library's and Douban Book's charts and subjects, and search
  finds books in the member's own language.

  @books/discovery/discovery-detail-language @unit
  Scenario: Book discovery prepares book pages in the member's interface language
    Given a member who uses the Chinese or English interface
    When they browse book charts or subjects and open a book
    Then the lists prepare book pages in the same language as the book page

  @books/discovery/discover-rails-and-grid @web
  Scenario: Discover shows book charts as rails, and becomes a grid once a chart, subject or language is chosen
    Given a member on the Books Discover tab
    When it opens
    Then it shows Open Library's trending books, the books the member is reading, a tile for each subject and each subject's books as rails, each with a link to see all of it
    And a member whose interface language is Chinese also sees Douban's new books and Top 250, first among the rails, while any other language leaves them out
    And every book opens its clean address at once, and a book the drive holds says where the member is in it
    And choosing a chart, a subject, a language or a period replaces the rails with one grid, kept in the address, and clearing the filters brings the rails back

  @books/discovery/douban-charts @unit
  Scenario: Douban's Top 250 and new books are listed in Douban's order for a member reading Chinese
    Given a member whose interface language is Chinese
    When they open Douban's Top 250 or new books (新书速递)
    Then each book is listed with its cover in Douban's order, without waiting on a match to Open Library
    And a member whose interface language is not Chinese is offered neither list, and Discover reads neither for them

  @books/discovery/douban-chart-holdings @unit
  Scenario: Only the Douban chart book the library owns is marked as held
    Given a Douban chart lists two books with the same title and author but different ids
    And the library holds one of those books
    When a member opens the chart
    Then the chart response marks only the book with the matching id as held

  @books/discovery/search-in-chinese @unit
  Scenario: A book search in Chinese also searches Douban Book
    Given a member searches books with Chinese, Japanese or Korean characters
    When the results load
    Then the books Douban Book finds are listed with their covers, each work once, alongside Open Library's
    And a Douban book Open Library also has opens as the same AirMeta book
