Feature: Artists
  An artist's page shows who they are, their most listened songs and their whole discography,
  with what the library holds of it.

  @music/artists/page @web
  Scenario: An artist page shows their whole discography, by kind
    Given an artist whose official releases include studio albums, singles and EPs, compilations, live albums, soundtracks or remixes, and releases led by another artist
    When a member opens the artist page
    Then it shows who the artist is, their most listened songs, and then Albums, with their essential albums first, Singles & EPs, Compilations, Live, Soundtracks, remixes and more, and Appears on, each leaving out a kind they have none of
    And each release is listed once, with how many of its tracks the library holds
    And the list can be narrowed to the releases held or missing, and opening a release's row shows its tracks

  @music/artists/profile @api
  Scenario: An artist page shows the artist's photo, a wide photo and their biography
    Given an artist whose photos and biography are known
    When a member opens the artist page
    Then it shows the artist's photo, a wide photo across the top, and a short biography with a link to the full article, and their albums' covers

  @music/artists/profile-partial @api
  Scenario: An artist page without a photo or biography still opens
    Given an artist without a known photo or biography, or a metadata service that cannot be reached
    When a member opens the artist page
    Then the page shows what is known and leaves out the rest, without an error

  @music/artists/photo-or-placeholder @web
  Scenario: An artist page with no known photo shows the placeholder, not an album cover
    Given an artist AirMeta has no photo of, whose albums have covers
    When a member opens the artist page
    Then the artist's picture is the placeholder, as it is in Music → Library

  @music/artists/discography @unit
  Scenario: An artist's discography arrives whole, with its covers
    Given an artist with many official releases
    When a member opens the artist page
    Then every release arrives at once with its kind, its listen count and its cover
    And a release without a cover shows the album placeholder
    And a busy metadata service shows the metadata busy error

  @music/artists/top-songs @unit
  Scenario: An artist page lists the artist's most listened songs
    Given the artist's songs ranked by listens
    When a member opens the artist page
    Then it lists the top songs in that order with their covers, each opening its song page and offering Request
    And when they cannot be ranked, the page leaves the list out without an error

  @music/artists/essential-albums @unit
  Scenario: Essential albums are the artist's most listened studio albums
    Given the artist's own studio albums, some with listen counts
    When the artist page is shown
    Then up to six of them, most listened first, lead the discography's Albums, and the rest follow newest first
    And there is no separate row of essential albums, so no album is shown twice
    And albums without a count are never essential
    And compilations, live albums and releases led by another artist are never essential

  @music/artists/request @web
  Scenario: Request on an artist page offers the artist's albums
    Given an artist with studio albums, EPs, singles and other releases, some albums missing from the library
    When a member chooses Request at the top of the artist page
    Then the dialog lists only the artist's albums, with the missing ones chosen
    And EPs, singles and other releases are requested from their own cards in the discography

  @music/artists/members @web
  Scenario: An artist page links a band and its members
    Given a band whose members MusicBrainz lists, and a musician who plays in bands
    When a member opens the band's page
    Then it lists the members, each opening their own artist page, and how many people listen to the band
    When they open the musician's page
    Then it lists the bands they play in

  @music/artists/airmeta-follow @unit
  Scenario: Follow an artist
    When the background job checks for new albums
    Then it uses the artist's discography from AirMeta
