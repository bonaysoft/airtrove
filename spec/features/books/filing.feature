Feature: Filing book downloads
  A finished book download is archived and filed with the book its files name, and the files of
  another book are left out.

  @books/filing/file-names-the-book @unit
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

  @books/filing/file-names-another-year @unit
  Scenario: A file that names another year than the catalog is filed when its title and author match
    Given a book whose catalog year is that of one edition, such as 1984 with the year 2010 of its Chinese edition
    When a finished download holds a file with the book's title and author and another year in brackets
    Then the file is filed with the book, under the catalog's year
    And a number in brackets that is the book's own title is not taken for a year
    And a file whose brackets hold anything else the book is not called is left out

  @books/filing/year-tells-files-apart @unit
  Scenario: Files of one download that name a book in different years are not filed as one book
    Given a finished download whose files name the book's title and author with different years
    When one of them names the catalog's year or no year
    Then only that one is filed, and the files naming other years are left out
    And when none does and their years differ, all of them are left out

  @books/filing/douban-only-filed @api
  Scenario: A book only Douban Book knows is archived and filed like any other
    Given a book Douban Book knows and Open Library does not, whose author carries a nationality mark
    When a release of it finishes downloading
    Then its file is archived under the author's name without the mark and filed in Books with that book
    And a file in the release that names another book is left out
    And a book Open Library holds is still refused while Open Library's own details may be out of date, as is a book with no title or no author

  @books/filing/degraded-open-library-filed @api
  Scenario: A book Open Library holds is archived and filed while another source has nothing on it
    Given a book whose title and author Open Library gives, and whose Douban page no longer exists
    When a release of it finishes downloading
    Then its file is archived under the title and author Open Library gives and filed in Books with that book
    And a file in the release that names another book is left out

  @books/filing/author-nationality-mark @unit
  Scenario: A book whose author carries a nationality mark is matched by the name alone
    Given a book whose author is written with a nationality mark, such as [英] 乔治·奥威尔 or (美) 斯蒂芬·金
    When releases for it are searched and judged
    Then the search names the author without the mark
    And a release naming the title and the author without the mark is accepted
    And a downloaded or scanned file naming the author without the mark, or by another name the catalog gives the author, is filed with the book

  @books/filing/audiobook-filed-by-tags @unit
  Scenario: An audiobook whose files carry tags is filed by its tags, whatever its files are called
    Given a book the library is filing an audiobook download of
    When the download's audio files carry the book's title as album, its author as artist and chapter numbers, under names that do not name the book
    Then each file is filed as the chapter its tags number, and a single file as the whole book
    And a file whose tags name another book, or another author, is not taken for this one
    And a file whose tags do not name the book is identified by its names as before
    And when chapters are missing or repeated, or a file beside them cannot be told to be a chapter or not, nothing is filed by tags
