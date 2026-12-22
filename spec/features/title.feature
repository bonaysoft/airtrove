Feature: Titles
  A title's page shows its artwork, says where it stands, and offers one action that follows
  that state: play it, play it while it arrives, wait, or get it. A title held in several
  versions plays the best one the browser can play.

  @title/state @unit
  Scenario: A title, season or episode says whether it is in the drive, on its way or requested
    Given the drive holds a film archived by any member, a download holds episodes of a season, and other works are requested
    When a member asks where several titles stand at once
    Then each answers in the drive, downloading, requested or nothing, the most advanced first
    And each episode of the season carries its own state, the others the season's

  @title/play-from-library @web
  Scenario: A film in the library plays in the web player
    Given a film whose files are in the library
    When a member opens its page
    Then the primary action is Play, with the chosen version's quality and size beside it
    And Play opens the web player on that version

  @title/waiting-and-get @web
  Scenario: A film not yet in the library says where it is or offers Request
    Given films the member has requested, has had approved, and has never asked for
    When they open each page
    Then the requested film waits for approval and the approved one waits for a release, neither playable
    And the film nobody asked for offers Request, which requests it

  @title/core-first @web
  Scenario: A title's main details show without waiting for its extras
    Given a title whose ratings, collection and related films are slow to read
    When a member opens the title
    Then its name, artwork, overview and actions show first
    And the extras appear as they arrive

  @title/rows @web
  Scenario: A film's page lists its cast and the director's other films
    Given a film whose director made other films
    When a member opens its page
    Then the page shows the logo art, the cast and the director's other films

  @title/details-extras @unit
  Scenario: A film's extras that cannot be read leave their rows empty
    Given a film whose collection, director's films and logos in several languages are known
    When the film's details are read
    Then they carry the collection's films in release order, the director's other films and the logo in the reader's language
    And a collection or credits read that fails leaves those rows empty instead of failing the page

  @title/versions-and-locations @unit
  Scenario: Identical copies in several storages are one version
    Given a film with two versions, one of them stored in two storages
    When a member reads its availability
    Then it has two versions, best quality first
    And the copied version lists both storages by name, the healthier one first, and plays from it
    And files in a disabled storage are left out

  @title/file-tech @unit
  Scenario: A file's container and codecs are read from its name
    Given release file names such as "Dune 2160p BluRay REMUX HEVC DV TrueHD 7.1.mkv"
    When the library describes the file
    Then it names the container, video codec, HDR format, bit depth, audio codec and channels the name states, and nothing it does not

  @title/default-version @web
  Scenario: The default version is the best one the browser can play
    Given a film with a 4K REMUX the browser cannot play and a 1080p WEB-DL it can
    When a member opens its page
    Then Play uses the 1080p WEB-DL
    And the version picker lists each version with its codecs, size, storages and whether the browser plays it

  @title/external-player @web
  Scenario: A version the browser cannot play opens in an external player
    Given a film whose chosen version the browser cannot play
    When a member opens its page
    Then the primary action is Play in IINA, which opens IINA on a play address of that version
    And no web player opens for it

  @title/play-address @api
  Scenario: An external player plays a version without signing in, for a short while
    Given a member who asks for a play address of a version
    When an external player opens the address without the member's session
    Then it plays the file from its storage
    And an address that was tampered with or has expired plays nothing

  @title/extras-read-once @api
  Scenario: Opening a title reads its details from the metadata source once
    Given a title whose main details were just read for a member
    When its extras are asked for, on a server that has not seen the title
    Then the extras are complete
    And the title's details are not read from the metadata source again

  @title/kept-chinese-name @api
  Scenario: An anime in the library shows its Chinese name without asking Bangumi
    Given Bangumi is on, and the library keeps the Chinese name of an anime TMDB has no Chinese title for
    When a member who reads Chinese opens it
    Then its main details carry the Chinese name, and Bangumi is not read
    And with Bangumi off, or for a member who reads another language, they carry TMDB's title

  @title/bangumi-same-title @unit
  Scenario: An anime takes its Chinese name and score from Bangumi only for the same title
    Given Bangumi is on, and it answers a search for an anime's original title
    When one of the answer's names is that title, and the two years, where both have one, are at most a year apart
    Then the anime shows the answer's Chinese name and score
    And an answer that is another title, or another year's work of the same title, gives neither

  @title/wrong-name-cleared @api
  Scenario: A Chinese name that belongs to another title goes away when the library is refreshed
    Given the library keeps a Chinese name for an anime, and Bangumi's answer for that anime is another title
    When the anime's metadata is refreshed
    Then the kept name is gone, and its page shows TMDB's title

  @title/heading-settles @web
  Scenario: A title's name does not change once it is shown
    Given an anime the library does not know, whose Chinese name arrives with its extras
    When the name arrives before the heading shows
    Then the heading shows the Chinese name from the start
    And when it arrives later, the heading keeps the name it already shows
