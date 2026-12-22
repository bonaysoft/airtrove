Feature: Series
  A series is held season by season and episode by episode, and a member goes on with it where
  they left off.

  @series/seasons @web
  Scenario: The season picker sums up what the library holds
    Given a series with a season fully in the library, a season partly in it and a season not aired yet
    When a member opens its page
    Then each season in the picker says how many episodes it has and how many are in the library, or that it has not aired
    And the chosen season is kept in the address, so opening that address shows the same season
    And choosing a season keeps the page where it was scrolled

  @series/missing-episodes @web
  Scenario: A season partly in the library says what it is missing
    Given a season of an ended series with some of its aired episodes in the library
    When a member opens the season
    Then the season's heading says how many of its episodes are in the library out of all of them, and its entry in the season picker how many aired episodes are missing
    And each missing episode says it is not in the library
    And the heading offers Request beside the season's name, which gets the missing episodes, unless the season is already asked for

  @series/episode-states @web
  Scenario: Each episode offers what its state allows
    Given a season whose episodes are in the library, downloading, asked for, or not aired yet
    When a member opens the season
    Then an episode the member can play is played by choosing it, and one they cannot play is not a link
    And a playable episode carries a play button on its picture, and any other state is a labelled badge on it, with nothing greyed out
    And an episode the member may watch while it downloads carries both, with the download's progress
    And an approved episode still waiting shows Queued, and an episode not aired yet shows when it airs
    And a watched episode carries a check on its picture, and a started one its progress and the time left

  @series/season-numbered-episode @unit
  Scenario: A downloaded episode named by its season and number is held in that season
    Given a downloaded anime episode whose file name gives a season and the number within it, such as "S2 - 05"
    When it enters the library
    Then it is held at that season and the episode number its name gives
    And a season its name or folder gives wins over the season an absolute number would air in
    And an absolute-numbered episode whose name and folder give no season is still held at the season and episode that aired that day
    And a name that gives its season and episode, such as "S02E05", is held as before

  @series/anime-other-titles @unit
  Scenario: A scanned anime file named by another of its titles is identified
    Given a storage holds an anime episode named by the romaji title, or another title the anime is known by, that the catalog does not show
    When an administrator scans
    Then it is filed as that anime's episode
    And a name that equals none of the titles stays unidentified

  @series/anime-season-title-unplaced @unit
  Scenario: A scanned anime file named by the title of one later season is not filed under the first
    Given a storage holds an anime episode named by the title of one later season, and numbered from the start of that season
    When an administrator scans
    Then it stays unidentified instead of being filed as the first season's episode of that number

  @series/up-next @unit
  Scenario: A series goes on where the member left off
    Given a member who has played episodes of a series
    Then it goes on with the episode they last played when they did not finish it
    And otherwise with the first unwatched episode after it, in season and episode order
    And before anything was played, or once every later episode is watched, there is nothing to go on with
