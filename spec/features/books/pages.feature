Feature: Book pages and library
  Books → Library lists the books the drive holds, by format. A book's page shows its editions,
  its one address and how far the member is in each format, and opening another book shows it at once.

  @books/pages/open-another-book @web
  Scenario: Opening another book from a book's page shows that book at once
    Given a member on a book's page
    When they open another book from its card, such as one of the author's other works
    Then the page shows the new book's cover, title and author at once, and marks the rest as loading
    And it never shows the book they left while the new one loads

  @books/pages/library @web
  Scenario: Books → Library lists the books the drive holds, by format
    Given ebooks and audiobooks in the library
    When a member opens Books
    Then the Library tab shows each book's cover, author, the formats held and how far the member is
    And it can be narrowed to ebooks or audiobooks, by reading state and by subject

  @books/pages/two-formats @unit
  Scenario: A book held in both formats keeps progress for each format
    Given a book whose ebook and audiobook are both filed in the library
    When a member opens the book page
    Then they can read the ebook and listen to the audiobook from it
    And the place reached in one format is kept apart from the place reached in the other

  @books/pages/edition-facts @unit
  Scenario: A book shows what Douban Book and Google Books know of its editions
    Given a book whose editions' ISBNs Douban Book or Google Books know
    When a member opens it
    Then it shows a reader score with how many rated it, the page count, publisher, translators and series, and a description when Open Library has none
    And a member reading in Chinese sees the Chinese title and Douban's description, from the edition in their script (simplified or traditional), found by title on Douban when Open Library lists no such edition

  @books/pages/one-address @web
  Scenario: A book opens at one address, wherever it was opened from
    Given a book, whether Open Library holds it or only Douban Book or an ISBN knows it
    When a member opens it from Discover, search, Saved, Library, a request, a download or the player, or by its ISBN, its Douban id or an old address
    Then it opens at the one address of its AirMeta book

  @books/pages/identity-stable @unit
  Scenario: A book got before Open Library knew it keeps its page, files and progress
    Given a book filed, saved and half read while only Douban Book knew it
    When Open Library later holds that book
    Then its page shows the same files, saved mark and reading progress, at the same address

  @books/pages/airmeta-editions @unit
  Scenario: Browse a book's editions
    When a member browses a work's editions or opens a specific edition
    Then the catalog reads the corresponding resource from AirMeta
