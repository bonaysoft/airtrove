Feature: Discovering music
  Music → Discover shows the charts, by genre and by country, and search finds albums, artists and
  songs. Every album, song and artist has one page, addressed by its AirMeta id.

  @music/discover/open-at-once @web
  Scenario: An album, song or artist opens at once from its card
    Given a member looking at a card for an album or an artist
    When they open it
    Then its page shows the card's cover, title and subtitle at once and marks the rest as loading
    And once it has loaded, the page shows the whole album or artist

  @music/discover/rails-and-grid @web
  Scenario: Discover shows charts as rails, and becomes a grid once a genre is chosen
    Given a member on the Music Discover tab
    When it opens
    Then it shows new releases, top albums, top songs and top artists as rails with their covers and photos, each with a link to see all of it
    And choosing a genre replaces the rails with one grid of that genre, kept in the address
    And clearing the filters brings the rails back

  @music/discover/charts-load-in-view @web
  Scenario: Discover loads each chart when it comes into view
    When a member opens Discover
    Then charts below the fold are loaded only when scrolled into view

  @music/discover/genre-tiles @web
  Scenario: Browse by genre shows each genre as a tile in its own colour
    Given a member on the Music Discover tab
    When they reach Browse by genre
    Then each genre is a tile in a colour of its own, with its name and a picture of it
    And clicking a tile opens the grid of that genre

  @music/discover/charts-by-genre @unit
  Scenario: A genre's chart lists its albums, songs and artists in chart order with their artwork
    Given a member on Music Discover
    When they look at the albums, songs or artists of a genre
    Then they are listed in chart order, each with its cover or photo

  @music/discover/charts-by-country @unit
  Scenario: A country's chart lists what is most played there, and says whose chart it is
    Given a member on Music Discover
    When they pick a country and look at its albums or songs
    Then the most played there are listed, each song with how it moved since the day before, or new or back on the chart
    And Discover names the chart it shows
    And Discover's opening rails include the songs most played in the country of the browser's language

  @music/discover/chart-detail-language @unit
  Scenario: Music charts prepare artist pages in the member's display language
    Given a member who reads metadata in Chinese or English
    When they browse a music chart and open an artist
    Then the chart prepares artist pages in the same language as the artist page

  @music/discover/chart-entries-link-directly @web
  Scenario: A chart entry opens its own page at once
    Given a chart lists songs, albums and artists
    When a member opens an entry
    Then its song, album or artist page opens without a lookup first

  @music/discover/search @web
  Scenario: Music search finds albums, artists and songs, to follow and to get
    Given AirMeta knows an artist and their songs
    When a member searches Music
    Then the results list albums, artists and songs, each artist with their photo and each song with the cover of its album
    And an artist offers Follow, and a song offers Request

  @music/discover/one-address @web
  Scenario: An album, a song or an artist opens at one address, wherever it was opened from
    Given an album, a song and an artist AirMeta knows
    When a member opens each from Music, search, a playlist or the player, or by an old MusicBrainz address
    Then each opens at its one address, by its AirMeta id
    And a song page shows the song, its artists and the album it is filed under, and plays it from the library or offers Request

  @music/discover/album-page-at-once @web
  Scenario: An album and its tracks arrive together
    Given an album AirMeta knows
    When a member opens its page
    Then the cover, title, artist, year and tracks show together, from one read
    And the page lists the artist's other albums

  @music/discover/not-yet-in-musicbrainz @web
  Scenario: Music AirMeta has not identified yet still has a page
    Given a song, an album or an artist on a chart that AirMeta has not identified
    When a member opens it
    Then its page shows its title and artist, says AirMeta has not identified it yet, and links to it where it came from
    And once it is identified, the same address opens its AirMeta page

  @music/discover/airmeta-identity @api
  Scenario: A catalog entry keeps its place when AirMeta assigns its permanent id
    Given a library with music and books filed under prefixed ids and songs on playlists
    When AirMeta supplies their permanent ids
    Then existing and newly filed entries use the same unprefixed AirMeta ids
    And old links still open them, with their files, requests, favorites and playlist positions intact
    And a MusicBrainz id remains available to players as a provider id only

  @music/discover/external-ids @api
  Scenario: Music details group artist, recording and release group ids by source
    Given AirMeta knows an album, its editions, tracks and artists
    When a member opens them or a song with no MusicBrainz match
    Then each MusicBrainz artist, recording or release group id appears in the external ids of the entry it identifies, alongside other known sources
    And the entry keeps its AirMeta address and has no separate MusicBrainz artist, recording or release group field

  @music/discover/musicbrainz-links @web
  Scenario: Albums and songs link to the matching MusicBrainz entry
    Given a song or album with external ids
    When a member opens its page
    Then the MusicBrainz link opens its recording or release group
    And the link is hidden if no id matches both source and type
