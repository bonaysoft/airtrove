Feature: Jellyfin
  Airtrove has a Jellyfin server built in, so Jellyfin clients can browse and play what the
  library holds, as the person signed in.

  @jellyfin/app-password @api
  Scenario: A Jellyfin client signs in with an app password until it is revoked
    Given a member who created an app password under Settings › Players
    When a client signs in with the server address shown there, their name and the app password
    Then the sign-in succeeds
    And after the password is revoked, signing in with it fails

  @jellyfin/guid-user-id @api
  Scenario: A client that expects Jellyfin's form of user id works
    Given a member whose account id is not in Jellyfin's form
    When a Jellyfin client signs in as that member
    Then it receives a user id in Jellyfin's form
    And it lists that member's libraries with the id written either way Jellyfin clients write it

  @jellyfin/desktop-connect @api
  Scenario: Jellyfin Desktop connects and learns there is no Jellyfin web app
    Given Jellyfin Desktop pointed at the server address shown under Settings › Players
    When it checks the address
    Then it finds the server there instead of retrying
    And the page it opens says Airtrove has no Jellyfin web app and names the apps that work
    And Jellyfin Desktop itself goes on from that page to Airtrove

  @jellyfin/client-accepts-the-address @api
  Scenario: A client that checks the address before signing in finds a Jellyfin server
    Given the server address shown under Settings › Players
    When a client reads the server's public information before signing in
    Then it reads that the server is a Jellyfin server
    And the name the server shows is still Airtrove

  @jellyfin/archived-visible-without-scan @api
  Scenario: A finished download plays in clients without a library scan
    Given a node stored a film and an episode of a series in a storage
    When a client browses the library and plays them
    Then both are there at once, and each plays straight from the storage

  @jellyfin/music-and-books @api
  Scenario: Music and books are in Jellyfin clients
    Given the library holds an album, an ebook and an audiobook
    When a Jellyfin client browses its libraries
    Then it finds a music library with the album under its artist, and a books library with the book and the audiobook
    And the album's tracks play in track order

  @jellyfin/artist-portraits @api
  Scenario: Music artists have portraits in Jellyfin
    Given the library already holds music by two artists and AirMeta has a portrait for one of them
    When Airtrove refreshes the library's metadata
    Then the Jellyfin artist and album artist lists show that artist's portrait
    And the other artist still appears with no portrait

  @jellyfin/track-duration @api
  Scenario: A Jellyfin client knows how long each track is
    Given the library holds a track whose details give no length
    When a Jellyfin client reads the track
    Then it reads the track's length from the file, so it can show the length and count a play to the end
    And a track the library held before it read lengths gets its length too, keeping its plays

  @jellyfin/music-genres @api
  Scenario: A music client browses by genre
    Given an album with a cover, several rock styles, Mandarin pop and an unclassified style, whose tracks name no genre
    When a Jellyfin music client lists the music genres
    Then it finds Rock once, C-Pop separately from Pop and Other, each with its own artwork
    And opening each genre finds the album and its tracks with the same genres

  @jellyfin/saved-is-favourite @api
  Scenario: Saved in Airtrove is Favourite in a Jellyfin client
    Given a member saved a film the library holds
    When they open a Jellyfin client
    Then the film is among their favourites
    And a film they mark as a favourite there is on their Saved list in Airtrove

  @jellyfin/unheld-hidden @api
  Scenario: A work the library does not hold is in no client list
    Given a member saved a film and put a song in a playlist, and the library holds neither
    When a Jellyfin client lists libraries, favourites, playlists, search results and what to resume
    Then neither appears

  @jellyfin/artwork-width @api
  Scenario: A Jellyfin client gets the artwork size its width asks for
    Given an album whose cover AirMeta serves by identity
    When a client asks for the album's picture with a width of 300
    Then it is sent to the 400 pixel cover
    And a client that names no width is sent to the stored address

  @jellyfin/stalled-drive-retried @api
  Scenario: A film on a stalled drive plays in a Jellyfin client
    Given a film stored on a Quark drive
    And the servers the drive first sends Airtrove to do not accept a connection
    When a Jellyfin client plays it
    Then Airtrove tries the drive's other servers, and the client gets the film from the first that answers

  @jellyfin/path-names-storage @api
  Scenario: A file's path in a Jellyfin client names the storage that holds it
    Given two storages that keep their files under the same folder, one of them a Google Drive
    When a Jellyfin client reads a film held in both
    Then each version's path starts with its storage's name and goes on with folder and file names
    And neither path shows a Google Drive folder id
