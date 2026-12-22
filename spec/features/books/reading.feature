Feature: Reading and listening to books
  An ebook is read in the browser and remembers where the member stopped, with highlights, notes,
  settings and read-aloud. An audiobook plays in the persistent mini player.

  @books/reading/read-in-browser @web
  Scenario: An ebook is read in the browser and remembers where the member stopped
    Given an ebook in the library as an EPUB, MOBI, AZW3, FB2, CBZ or PDF
    When a member reads it from the book page
    Then it opens in the browser reader at the place they last reached
    And turning pages saves the new place
    And the file can be downloaded instead from the book page

  @books/reading/reader-navigation @web
  Scenario: A reader finds their way around an EPUB
    Given an EPUB from the library
    When a member reads it in the browser
    Then they can open its contents and go to any chapter
    And they can search the whole book and go to any match
    And they can drag the progress bar to any point in the book
    And a footnote opens over the page without leaving it

  @books/reading/reading-settings @web
  Scenario: A member reads with their own text size, spacing, typeface and layout
    Given a member reading an EPUB in the browser
    When they change the text size, line spacing, typeface or switch between pages and one long scroll
    Then the book is laid out that way at once
    And every book they open on that device reads the same way

  @books/reading/highlights-and-notes @web
  Scenario: A reader highlights passages, writes notes on them and finds them again
    Given a member reading an EPUB, MOBI, AZW3 or FB2 in the browser
    When they select some text and pick a colour
    Then the passage stays highlighted in that colour, on this and every other device
    And they can write a note on a highlight, change its colour or remove it
    And the list of their highlights and notes takes them back to any of them

  @books/reading/annotations-private @api
  Scenario: A member's highlights and notes are their own
    Given a member who highlighted passages of a book in the library
    When another member reads the same file
    Then they see none of those highlights and cannot change or remove them

  @books/reading/read-aloud @web
  Scenario: A reader has the book read aloud by the browser's voice
    Given a member reading an EPUB, MOBI, AZW3 or FB2 in a browser that can speak
    When they ask for the book to be read aloud
    Then it is read from the page they are on, sentence by sentence, each sentence marked and kept on screen
    And it reads on into the next chapter
    And they can pause, go back or forward a paragraph, change the pace and stop

  @books/reading/book-scripts-blocked @web
  Scenario: A book's own scripts never run in the reader
    Given an EPUB from the library whose pages carry scripts
    When a member reads it in the browser
    Then its text shows and none of its scripts runs

  @books/reading/listen @web
  Scenario: An audiobook is listened to by chapter, with speed and a sleep timer
    Given an audiobook in the library
    When a member plays it from the book page
    Then it plays in the mini player from where they stopped, which keeps playing on another page
    And they can jump to a chapter, change the speed and set a sleep timer for some minutes or the end of the chapter
