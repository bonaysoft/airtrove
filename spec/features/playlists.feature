Feature: Playlists
  Playlists are personal, ordered lists of what the library holds, films and series or songs.
  They are the built-in Jellyfin server's playlists, so one made on the web is in every Jellyfin
  client and one made in Infuse is on the web. They live under Mine → Playlists.

  @playlists/jellyfin-shared @unit
  Scenario: A playlist made on the web is in Jellyfin clients, and the other way round
    Given a member with a film in the library and a Jellyfin client signed in as them
    When they create a playlist with the film on the web
    Then the Jellyfin client lists that playlist with the film
    And a playlist the client creates is listed on the web with its entries

  @playlists/announced-by-media @api
  Scenario: A Jellyfin client tells a playlist of songs from a playlist of films
    Given a member's playlist holding songs and a member's playlist holding a film
    When a Jellyfin client lists the member's playlists
    Then it reads the playlist of songs as an audio playlist
    And it reads the playlist of films as a video playlist
    And it reads an empty playlist it created for audio as an audio playlist

  @playlists/cover-tag @api
  Scenario: A playlist's cover tag matches an item's in Jellyfin clients
    Given a member's playlist with a cover stored as an absolute address
    When a Jellyfin client reads the playlist
    Then it reads the cover's last path segment as the image tag, as it does for an item
    And the playlist's image route still serves the cover

  @playlists/collage-cover @unit
  Scenario: A playlist's cover is drawn from what it holds, the same on the web and in Jellyfin clients
    Given a member's playlist that no music platform gave a cover
    When its entries change, or Jellyfin clients change it, or a song's album cover arrives
    Then its cover is one square image of the covers of its first four different entries, two by two
    And a song without a cover of its own is shown by its album's cover, and fewer covers repeat in order
    And the web and Jellyfin clients show that same image, which anyone with its address can load

  @playlists/private @unit
  Scenario: A playlist belongs to the member who made it
    Given a playlist another member made
    When a member asks for it, or tries to change or delete it
    Then it is not found

  @playlists/list-and-create @web
  Scenario: Mine → Playlists lists every playlist and makes new ones
    Given a member with playlists of films and of music
    When they open Playlists
    Then each playlist shows a mosaic of its first entries, its name and what it holds
    And All, Films & Series and Music filter them, and New playlist makes one by name

  @playlists/music-entries @unit
  Scenario: A playlist of songs reads back what each song is
    Given a playlist holding songs the library has
    When a member opens it
    Then each entry carries the song's title, artists, album, cover and length, and opens the song's page
    And an entry the library cannot describe is kept, named by what the catalog calls it

  @playlists/removed-stops-syncing @unit
  Scenario: Removing a playlist stops the platform syncing into it
    Given a playlist synced from a music platform
    When the member deletes it
    Then the playlist is gone, and the platform no longer syncs into it

  @playlists/play-reorder-remove @web
  Scenario: A playlist plays all, shuffles, reorders and removes
    Given a member's playlist of several entries
    When they open it
    Then Play all opens the web player at the first entry and continues with the next one
    And Shuffle plays the entries in a random order
    And dragging an entry, or moving it with the keyboard, changes its place
    And removing an entry takes it out of the playlist

  @playlists/songs-play @web
  Scenario: A playlist of songs plays all, shuffles, reorders and removes
    Given a member's playlist of songs the library has, added by hand or synced from a music platform
    When they open it
    Then Play all plays them in order in the player, and Shuffle plays them in a random order
    And each identified entry opens its AirMeta song page, whichever platform it came from
    And dragging an entry changes its place, and removing one takes it out of the playlist

  @playlists/add-from-title @web
  Scenario: A title in the library can be added to a playlist from its page
    Given a film or series in the library
    When a member chooses More → Add to playlist on its page
    Then they pick one of their playlists, or make a new one, and the title is added at its end
