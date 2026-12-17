Feature: Metadata
  Titles' details, artwork, scores and charts come from the outside sources an administrator
  sees on Admin › Metadata › Sources. Each is read through AirMeta, which needs no key of the
  administrator's, or directly, with the administrator's own key where it needs one.

  @metadata/sources-one-list @web
  Scenario: Admin › Metadata › Sources lists every metadata and subtitle source alike
    Given an authenticated administrator on Admin › Metadata › Sources
    When the page loads
    Then every metadata source and every subtitle source is listed together, AirMeta first and then the required sources
    And each says how it is read (through AirMeta, with the administrator's own key, or directly), what it last found, and whether it works

  @metadata/source-listed-before-use @unit
  Scenario: Airtrove reads no outside source that is not listed on Admin › Metadata › Sources
    Given an outside service Airtrove reads metadata, artwork, charts or schedules from
    Then it has its own row on Admin › Metadata › Sources, or is named among AirMeta's upstreams on AirMeta's row
    And Douban Book has no row of its own: it comes inside AirMeta's composed book answers, named on AirMeta's row
    And MusicBrainz and Open Library are named on AirMeta's row
    And a source with a row of its own is read only while its row allows it

  @metadata/keyed-source-on-with-key @unit
  Scenario: A source that needs a key is on only while it can be read
    Given a source that needs an instance key, such as OMDb, MDBList or fanart.tv
    Then it is on while AirMeta serves it or the administrator saved its key, until the administrator turns it off
    And without either it stays off, whatever its switch says

  @metadata/title-changing-source-starts-off @unit
  Scenario: A source that changes what titles show starts off
    Given a source that needs no key but changes what titles show, such as Bangumi
    Then Bangumi stays off until the administrator turns it on
    And while it is off it is not read

  @metadata/proxy-reads-without-key @api
  Scenario: A source read through AirMeta needs no key of the administrator's
    Given AirMeta serves a source and the administrator chose to read it through AirMeta
    When members search, open titles or see artwork from that source
    Then it is read through AirMeta, and no key of the administrator's is sent anywhere

  @metadata/direct-reads-with-own-key @api
  Scenario: A source read directly uses the administrator's own key
    Given the administrator chose to read a source directly, or AirMeta does not serve it
    When members search, open titles or see artwork from that source
    Then it is read from the source itself, with the administrator's key when it needs one

  @metadata/proxy-only-when-listed @web
  Scenario: Reading through AirMeta is offered only for sources AirMeta serves
    Given an authenticated administrator on Admin › Metadata › Sources
    When AirMeta does not serve a source
    Then that source offers only the direct connection

  @metadata/source-sample @web
  Scenario: Each metadata source shows a sample read through its current settings
    Given an authenticated administrator on Admin › Metadata › Sources
    When they switch a source between AirMeta and direct
    Then its card reads a sample item again through the new settings
    And when the read fails, the card says why

  @metadata/key-asked-on-enable @web
  Scenario: Turning on a source that needs a key asks for the key first
    Given an authenticated administrator on Admin › Metadata › Sources
    When they turn on a metadata or subtitle source that needs a key or an account and has none
    Then they are asked for it, nothing is saved until they give it, and the source is turned on with it

  @metadata/credentials-hidden @api
  Scenario: A source's credentials are never shown back
    Given an administrator who saved a source with its key
    When they or anyone else read the sources
    Then the key is never shown, and the source keeps working with it

  @metadata/scores-and-logos @api
  Scenario: Optional sources add scores and a logo to a title
    Given OMDb and MDBList are turned on and fanart.tv is available
    When anyone opens a title that has an IMDb id and no logo of its own
    Then the title shows its IMDb, Rotten Tomatoes, Metacritic, Letterboxd and Trakt scores, each once, and the fanart.tv logo

  @metadata/refresh-airing-daily @unit
  Scenario: Airing series refresh daily, the rest at the chosen frequency
    Given an administrator who refreshes library metadata monthly
    When the scheduled refresh runs
    Then series still airing are refreshed when their metadata is a day old
    And every other library item when its metadata is a month old
    And Admin › Metadata › Preferences shows the date of the last full refresh

  @metadata/refresh-backfills-imdb-id @api
  Scenario: Refreshing a film or series records an IMDb id added after it was cataloged
    Given a film and a series already in the library without an IMDb id
    When their metadata refreshes after TMDB links an IMDb id to each
    Then both titles carry their IMDb id without duplicating or replacing existing ids
    And features keyed by IMDb id, such as opening and credits markers, work for them

  @metadata/held-works-shown-without-the-service @api
  Scenario: What members hold and saved shows while the metadata service is away
    Given a member whose saved and held works were read once when they were added
    When they open their lists while the metadata service cannot be reached
    Then every title, poster and cover shows, without asking the metadata service

  @metadata/busy-reported @unit
  Scenario: A busy metadata service is reported, not asked again
    Given the metadata service answers that it is busy
    When a member opens a title
    Then they are told metadata is busy and to try again shortly
    And the metadata service is asked only once

  @metadata/busy-localised @web
  Scenario: A busy metadata service is explained in the member's own language
    Given the metadata service answers that it is busy
    When a member opens a title
    Then the page explains metadata is busy in the member's interface language

  @metadata/busy-pauses-background-work @unit
  Scenario: Background work pauses while the metadata service is busy
    Given the metadata service said it is busy for a minute
    When a scheduled job would read metadata within that minute
    Then it reads nothing from the metadata service
    And it resumes on its next run after the minute

  @metadata/instance-identified-only-to-airmeta @unit
  Scenario: Airtrove proves which instance it is only to AirMeta
    Given an instance that is registered, or holds a license
    When it reads metadata through AirMeta, and when it reads any other service
    Then each read from AirMeta carries the instance's proof, and no other service ever receives it
    And a fresh instance with neither reads AirMeta all the same

  @metadata/item-source-errors @api
  Scenario: Book and music pages explain why an item cannot be read
    Given a book or music item whose metadata source is turned off or whose id the source does not have
    When a member opens the item's page
    Then a turned-off source says an administrator can enable it in Settings › Metadata
    And an unknown id says the id may be stale and the response keeps the source's own message

  @metadata/request-source-off-or-unknown @unit
  Scenario: A request that cannot read its item says whether its source is off or the id is unknown
    Given a member requests an item whose metadata source is turned off, or an id the source does not have
    When the request tries to read the item in the background
    Then Requests shows that it was rejected in the member's language
    And a turned-off source says an administrator can enable it in Settings › Metadata
    And an unknown id says the id may be stale and keeps the source's own message
    And the requester can withdraw the rejected request
