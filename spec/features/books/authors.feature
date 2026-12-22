Feature: Book authors
  An author has a page with their photo, biography and works, and authors are told apart by their ids.

  @books/authors/author-page @unit
  Scenario: An author has a page with their photo, biography and books
    Given an author Open Library holds, or a Douban author
    When a member opens the author's page
    Then the page shows their photo, life years and a biography from Wikipedia, or from their Douban person page (first for a member reading in Chinese)
    And their works are listed, each showing whether the library holds it or is getting it, and can be narrowed to those held or missing
    And the works the library neither holds nor is getting can be requested together, which follows the author as well
    And a Douban author who is also an Open Library author opens the one page of their AirMeta author

  @books/authors/author-by-id @unit
  Scenario: Authors are told apart by their ids, never by their names
    Given two authors who share a name
    When a member opens a book by one of them, clicks the author's name, or reads "More by" on its page
    Then the author's page and the works listed are that author's alone, read by the author's id
    And a held book counts as theirs only when it credits their AirMeta author

  @books/authors/airmeta-author-works @unit
  Scenario: Browse an author's works
    When a member opens the works of a book author
    Then AirMeta returns the author's works with the requested sort order
