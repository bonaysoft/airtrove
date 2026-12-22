Feature: Books
  Books has the same three tabs as Films & Series and Music: Library (the books the drive holds),
  Discover (Open Library's and Douban Book's lists) and Saved (the books the member saved). A book can be held
  as an ebook, an audiobook or both. An ebook is read in the browser by default and can also be
  downloaded as its file. An audiobook plays in the persistent mini player. A book is asked for
  whole: it is got in each format a release is found in, under the book rules of the fulfilment rules.

  @books/discovery-detail-language @unit
  Scenario: Book discovery prepares book pages in the member's interface language
    Given a member who uses the Chinese or English interface
    When they browse book charts or subjects and open a book
    Then the lists prepare book pages in the same language as the book page

  @books/open-another-book @web
  Scenario: Opening another book from a book's page shows that book at once
    Given a member on a book's page
    When they open another book from its card, such as one of the author's other works
    Then the page shows the new book's cover, title and author at once, and marks the rest as loading
    And it never shows the book they left while the new one loads

  @books/library @web
  Scenario: Books → Library lists the books the drive holds, by format
    Given ebooks and audiobooks in the library
    When a member opens Books
    Then the Library tab shows each book's cover, author, the formats held and how far the member is
    And it can be narrowed to ebooks or audiobooks, by reading state and by subject

  @books/two-formats @unit
  Scenario: A book held in both formats keeps progress for each format
    Given a book whose ebook and audiobook are both filed in the library
    When a member opens the book page
    Then they can read the ebook and listen to the audiobook from it
    And the place reached in one format is kept apart from the place reached in the other

  @books/read-in-browser @web
  Scenario: An ebook is read in the browser and remembers where the member stopped
    Given an ebook in the library as an EPUB, MOBI, AZW3, FB2, CBZ or PDF
    When a member reads it from the book page
    Then it opens in the browser reader at the place they last reached
    And turning pages saves the new place
    And the file can be downloaded instead from the book page

  @books/reader-navigation @web
  Scenario: A reader finds their way around an EPUB
    Given an EPUB from the library
    When a member reads it in the browser
    Then they can open its contents and go to any chapter
    And they can search the whole book and go to any match
    And they can drag the progress bar to any point in the book
    And a footnote opens over the page without leaving it

  @books/reading-settings @web
  Scenario: A member reads with their own text size, spacing, typeface and layout
    Given a member reading an EPUB in the browser
    When they change the text size, line spacing, typeface or switch between pages and one long scroll
    Then the book is laid out that way at once
    And every book they open on that device reads the same way

  @books/highlights-and-notes @web
  Scenario: A reader highlights passages, writes notes on them and finds them again
    Given a member reading an EPUB, MOBI, AZW3 or FB2 in the browser
    When they select some text and pick a colour
    Then the passage stays highlighted in that colour, on this and every other device
    And they can write a note on a highlight, change its colour or remove it
    And the list of their highlights and notes takes them back to any of them

  @books/annotations-private @api
  Scenario: A member's highlights and notes are their own
    Given a member who highlighted passages of a book in the library
    When another member reads the same file
    Then they see none of those highlights and cannot change or remove them

  @books/read-aloud @web
  Scenario: A reader has the book read aloud by the browser's voice
    Given a member reading an EPUB, MOBI, AZW3 or FB2 in a browser that can speak
    When they ask for the book to be read aloud
    Then it is read from the page they are on, sentence by sentence, each sentence marked and kept on screen
    And it reads on into the next chapter
    And they can pause, go back or forward a paragraph, change the pace and stop

  @books/book-scripts-blocked @web
  Scenario: A book's own scripts never run in the reader
    Given an EPUB from the library whose pages carry scripts
    When a member reads it in the browser
    Then its text shows and none of its scripts runs

  @books/listen @web
  Scenario: An audiobook is listened to by chapter, with speed and a sleep timer
    Given an audiobook in the library
    When a member plays it from the book page
    Then it plays in the mini player from where they stopped, which keeps playing on another page
    And they can jump to a chapter, change the speed and set a sleep timer for some minutes or the end of the chapter

  @books/get-whole @unit
  Scenario: A book is asked for whole, in each format a release is found in
    Given a book the drive does not hold
    When a member chooses Request on the book page
    Then one request is made for the book, which every member sees on the book page
    And the ebook is searched for, and the audiobook when no ebook is found, each preferring the format the rules name
    And once a format arrives the request is done, and the format still missing is looked for until a month after
    And the ebook is archived as "Ebooks/Author/Title - Author (Year).epub" and a single audiobook as "Audiobooks/Author/Title (Year).m4b", using the configured shelves and actual file extensions
    And numbered chapters go together under "Audiobooks/Author/Title (Year)" and a scan reads back the same book

  @books/file-names-the-book @unit
  Scenario: A file is filed with the book it names, and not with the one it was downloaded for
    Given a book the library is filing a download of
    When the download holds files named after another book, such as the discs of three novels in one release
    Then only the files that name that book are filed with it, and the others are left out
    And the formats a release or folder names, such as [MOBI] or [EPUB-MOBI-PDF], are not taken for part of the book's name
    And a tag that says anything more than formats still leaves the file out
    And a numbered part needs evidence that the containing release or folder identifies that book
    And a chapter number cannot override a conflicting book or author in the file name
    And a gap, a duplicate chapter or a missing part of a declared total stops the whole chapter upload
    And without reliable book metadata the upload stops before creating a file on the drive

  @books/file-names-another-year @unit
  Scenario: A file that names another year than the catalog is filed when its title and author match
    Given a book whose catalog year is that of one edition, such as 1984 with the year 2010 of its Chinese edition
    When a finished download holds a file with the book's title and author and another year in brackets
    Then the file is filed with the book, under the catalog's year
    And a number in brackets that is the book's own title is not taken for a year
    And a file whose brackets hold anything else the book is not called is left out

  @books/year-tells-files-apart @unit
  Scenario: Files of one download that name a book in different years are not filed as one book
    Given a finished download whose files name the book's title and author with different years
    When one of them names the catalog's year or no year
    Then only that one is filed, and the files naming other years are left out
    And when none does and their years differ, all of them are left out

  @books/douban-only-filed @api
  Scenario: A book only Douban Book knows is archived and filed like any other
    Given a book Douban Book knows and Open Library does not, whose author carries a nationality mark
    When a release of it finishes downloading
    Then its file is archived under the author's name without the mark and filed in Books with that book
    And a file in the release that names another book is left out
    And a book Open Library holds is still refused while Open Library's own details may be out of date, as is a book with no title or no author

  @books/degraded-open-library-filed @api
  Scenario: A book Open Library holds is archived and filed while another source has nothing on it
    Given a book whose title and author Open Library gives, and whose Douban page no longer exists
    When a release of it finishes downloading
    Then its file is archived under the title and author Open Library gives and filed in Books with that book
    And a file in the release that names another book is left out

  @books/discover-rails-and-grid @web
  Scenario: Discover shows book charts as rails, and becomes a grid once a chart, subject or language is chosen
    Given a member on the Books Discover tab
    When it opens
    Then it shows Open Library's trending books, the books the member is reading, a tile for each subject and each subject's books as rails, each with a link to see all of it
    And a member whose interface language is Chinese also sees Douban's new books and Top 250, first among the rails, while any other language leaves them out
    And every book opens its clean address at once, and a book the drive holds says where the member is in it
    And choosing a chart, a subject, a language or a period replaces the rails with one grid, kept in the address, and clearing the filters brings the rails back

  @books/douban-charts @unit
  Scenario: Douban's Top 250 and new books are listed in Douban's order for a member reading Chinese
    Given a member whose interface language is Chinese
    When they open Douban's Top 250 or new books (新书速递)
    Then each book is listed with its cover in Douban's order, without waiting on a match to Open Library
    And a member whose interface language is not Chinese is offered neither list, and Discover reads neither for them

  @books/douban-chart-holdings @unit
  Scenario: Only the Douban chart book the library owns is marked as held
    Given a Douban chart lists two books with the same title and author but different ids
    And the library holds one of those books
    When a member opens the chart
    Then the chart response marks only the book with the matching id as held

  @books/edition-facts @unit
  Scenario: A book shows what Douban Book and Google Books know of its editions
    Given a book whose editions' ISBNs Douban Book or Google Books know
    When a member opens it
    Then it shows a reader score with how many rated it, the page count, publisher, translators and series, and a description when Open Library has none
    And a member reading in Chinese sees the Chinese title and Douban's description, from the edition in their script (simplified or traditional), found by title on Douban when Open Library lists no such edition

  @books/search-in-chinese @unit
  Scenario: A book search in Chinese also searches Douban Book
    Given a member searches books with Chinese, Japanese or Korean characters
    When the results load
    Then the books Douban Book finds are listed with their covers, each work once, alongside Open Library's
    And a Douban book Open Library also has opens as the same AirMeta book

  @books/one-address @web
  Scenario: A book opens at one address, wherever it was opened from
    Given a book, whether Open Library holds it or only Douban Book or an ISBN knows it
    When a member opens it from Discover, search, Saved, Library, a request, a download or the player, or by its ISBN, its Douban id or an old address
    Then it opens at the one address of its AirMeta book

  @books/identity-stable @unit
  Scenario: A book got before Open Library knew it keeps its page, files and progress
    Given a book filed, saved and half read while only Douban Book knew it
    When Open Library later holds that book
    Then its page shows the same files, saved mark and reading progress, at the same address

  @books/legacy-request @api
  Scenario: A request for a book filed under a legacy id stays visible and fulfils without waiting for metadata refresh
    Given a member has an approved request for a book catalogued only under a legacy external id
    When they open My requests and automatic fulfilment runs
    Then the request is listed and counted without waiting for metadata refresh
    And fulfilment upgrades the book to its AirMeta identity and starts its download

  @books/author-page @unit
  Scenario: An author has a page with their photo, biography and books
    Given an author Open Library holds, or a Douban author
    When a member opens the author's page
    Then the page shows their photo, life years and a biography from Wikipedia, or from their Douban person page (first for a member reading in Chinese)
    And their works are listed, each showing whether the library holds it or is getting it, and can be narrowed to those held or missing
    And the works the library neither holds nor is getting can be requested together, which follows the author as well
    And a Douban author who is also an Open Library author opens the one page of their AirMeta author

  @books/author-by-id @unit
  Scenario: Authors are told apart by their ids, never by their names
    Given two authors who share a name
    When a member opens a book by one of them, clicks the author's name, or reads "More by" on its page
    Then the author's page and the works listed are that author's alone, read by the author's id
    And a held book counts as theirs only when it credits their AirMeta author

  @books/airmeta-editions @unit
  Scenario: Browse a book's editions
    When a member browses a work's editions or opens a specific edition
    Then the catalog reads the corresponding resource from AirMeta

  @books/airmeta-author-works @unit
  Scenario: Browse an author's works
    When a member opens the works of a book author
    Then AirMeta returns the author's works with the requested sort order

  @books/author-nationality-mark @unit
  Scenario: A book whose author carries a nationality mark is matched by the name alone
    Given a book whose author is written with a nationality mark, such as [英] 乔治·奥威尔 or (美) 斯蒂芬·金
    When releases for it are searched and judged
    Then the search names the author without the mark
    And a release naming the title and the author without the mark is accepted
    And a downloaded or scanned file naming the author without the mark, or by another name the catalog gives the author, is filed with the book
