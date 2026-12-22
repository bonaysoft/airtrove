Feature: Requesting books
  A book is asked for whole: it is got in each format a release is found in, under the book rules
  of the fulfilment rules. A request for a book filed under a legacy id stays visible and fulfils.

  @books/requests/get-whole @unit
  Scenario: A book is asked for whole, in each format a release is found in
    Given a book the drive does not hold
    When a member chooses Request on the book page
    Then one request is made for the book, which every member sees on the book page
    And the ebook is searched for, and the audiobook when no ebook is found, each preferring the format the rules name
    And once a format arrives the request is done, and the format still missing is looked for until a month after
    And the ebook is archived as "Ebooks/Author/Title - Author (Year).epub" and a single audiobook as "Audiobooks/Author/Title (Year).m4b", using the configured shelves and actual file extensions
    And numbered chapters go together under "Audiobooks/Author/Title (Year)" and a scan reads back the same book

  @books/requests/legacy-request @api
  Scenario: A request for a book filed under a legacy id stays visible and fulfils without waiting for metadata refresh
    Given a member has an approved request for a book catalogued only under a legacy external id
    When they open My requests and automatic fulfilment runs
    Then the request is listed and counted without waiting for metadata refresh
    And fulfilment upgrades the book to its AirMeta identity and starts its download
