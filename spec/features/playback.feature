Feature: Playing
  A file the browser can play opens in a full-screen web player; everything else goes to an
  external player. Where a person stopped, and what they finished, is one play state shared by
  the web player and every Jellyfin client.

  @playback/web-player @web
  Scenario: The web player offers tracks and scrubbing with a preview
    Given a film in the library whose version the browser plays, with a subtitle file stored next to it
    When a member plays it
    Then it plays full screen with the stored subtitle as a track they can switch, and audio tracks the browser reports
    And until it can play, the title's logo art pulses over its picture (a spinner when it has none)
    And its Back returns to the page it was opened from, whose own Back then leaves in one press
    And hovering the scrub bar shows the time and a frame there, and clicking it seeks

  @playback/jellyfin-desktop-mpv @web
  Scenario: In Jellyfin Desktop the web player plays every format through its own player
    Given Airtrove opened in Jellyfin Desktop, and a film whose version a browser cannot play, with a stored subtitle
    When a member plays it
    Then Jellyfin Desktop plays the file under the page, behind the same controls, with no external player needed
    And the title page offers Play for every version, and names Jellyfin Desktop where it would name the browser
    And the controls, keys, saved place and stored subtitle work as in a browser, and nothing from an earlier title stays over the video

  @playback/keyboard @web
  Scenario: The player's keys map to its commands
    Given the web player
    When a key is pressed
    Then Space or K plays and pauses, the arrows or J and L seek ten seconds, up and down change the volume, M mutes, F goes full screen, C switches subtitles, N plays the next episode and S skips the intro
    And the digits 0 to 9 jump to that tenth of the title, and > and < play faster or slower
    And a key pressed with Command, Control or Alt does nothing

  @playback/speed @web
  Scenario: The web player plays slower or faster
    Given a film playing in the web player
    When the member picks a speed from half to double in the player's settings, or presses > or <
    Then the film plays at that speed and the control bar shows it

  @playback/remember-preferences @web
  Scenario: The web player remembers how the member likes to watch
    Given a member who changed the volume, muted, picked a speed, chose a subtitle language or turned subtitles off, and set the subtitle size
    When they play another title in the same browser
    Then it starts with the same volume, mute, speed and subtitle size
    And it picks a stored subtitle in the language they chose, or none when they turned subtitles off

  @playback/subtitle-style @web
  Scenario: Subtitles can be made larger or smaller and stay readable everywhere
    Given a film playing with a subtitle on
    When the member sets the subtitle size to small, medium or large
    Then the lines are drawn at that size above the controls
    And in picture in picture, and in the phone's own full screen, the browser shows the same subtitle

  @playback/tracks-fit-screen @web
  Scenario: The tracks panel fits the screen however many tracks a title has
    Given a film whose release offers more audio and subtitle tracks than the screen holds
    When a member opens the tracks panel in the web player
    Then each list scrolls inside the panel, so every track can be reached

  @playback/embedded-tracks @web
  Scenario: The tracks panel offers the audio and subtitle tracks inside a file
    Given a film whose file holds several audio and subtitle tracks
    When a member opens the tracks panel in the web player
    Then it lists each of them with its language and title, beside the stored subtitles
    And in Jellyfin Desktop, or for audio in a browser that can switch audio tracks, picking one plays it
    And a browser that cannot switch them shows them as not selectable and says so
    And in Jellyfin Desktop the next title picks an embedded subtitle in the language the member chose, when it has no stored one

  @playback/embedded-tracks-read @api
  Scenario: The tracks inside a file are read from its header once
    Given a film in the library, filed before or after Airtrove listed embedded tracks
    When a member first asks for its tracks
    Then Airtrove reads the file's header, not the whole file, and keeps the tracks with the file
    And later plays read no storage, until the file changes
    And a file whose header cannot be read lists no tracks and plays as before

  @playback/touch @web
  Scenario: On a touch screen the player answers taps the way phone players do
    Given the web player on a phone or tablet
    When the member taps the picture
    Then the controls show or hide, and playback does not pause
    And a double tap on the left or right side seeks ten seconds back or forward, with a mark showing which way
    And taps on the control bar and panels, between their buttons included, touch only the controls, never the picture

  @playback/phone-sideways @web
  Scenario: On a phone the player opens sideways
    Given a member holding a phone upright, whether or not its screen may turn
    When they open the player
    Then the picture and the controls fill the screen sideways, clear of the camera and the home indicator
    And seeking follows the sides as the member sees them
    And a button turns the player upright and back

  @playback/media-session @web
  Scenario: The system's media controls show and steer what is playing
    Given a film or episode playing in the web player
    When the member uses the lock screen, the notification or the keyboard's media keys
    Then they show the title and its artwork, and play, pause, seek ten seconds and jump to the next episode

  @playback/remote-playback @web
  Scenario: A browser that can send video to a TV offers it
    Given a browser that reports an AirPlay or remote playback device
    When the member opens the player
    Then a button sends the video to that device

  @playback/hls @web
  Scenario: The web player plays a film its storage streams only as HLS
    Given a film whose storage streams it only as HLS
    When a member plays it in the web player
    Then it plays, through the browser's own HLS where it has one and through hls.js elsewhere
    And a film that plays as a file starts as before, with no extra request

  @playback/uc-refused @web
  Scenario: A film a UC account cannot play outside UC says why
    Given a film whose UC account cannot play it outside UC
    When a member plays it in the web player
    Then the player says the UC account cannot play the file outside UC and offers Retry
    And Retry plays the film again once its storage offers a version that plays, without the notice
    And another failure still shows the generic playback message

  @playback/retry @web
  Scenario: A title that stops playing can be retried where it stopped
    Given a film whose stream fails while playing
    When the player says it cannot play
    Then Retry loads the stream again and goes on from where it stopped

  @playback/next-episode @web
  Scenario: The next episode follows at the credits, and its countdown can be cancelled
    Given an episode whose next episode is in the library
    When the credits begin, or half a minute before the end without credits markers
    Then a card offers the next episode and counts down to playing it
    And Watch credits cancels the countdown, while Play now plays it at once

  @playback/skip-intro @web
  Scenario: Skip intro shows while the opening plays, when the episode has markers
    Given an episode with an opening marker
    When the opening plays
    Then Skip intro shows and jumps to the end of the opening
    And without markers there is no Skip intro

  @playback/markers-from-the-marker-source @api
  Scenario: An episode's opening and credits come from the source that keeps markers
    Given an episode whose series the marker source knows
    When a member opens the episode
    Then it says where the opening and the credits start and end
    And an episode the marker source does not know has neither
    And a Jellyfin client gets the same opening and credits as media segments

  @playback/player-switch @web
  Scenario: The player a member picks for Play is remembered
    Given a film in the library whose version the browser plays
    When a member picks Infuse in the menu beside Play, or under Settings › Players
    Then the primary action becomes Play in Infuse, opening Infuse on a play address
    And the choice is saved for them, so the next title page opens with Infuse
    And a version the browser cannot play shows the browser as not supported and falls back to IINA

  @playback/external-players @web
  Scenario: Each external player opens through its own link
    Given a play address
    When it is handed to a player
    Then IINA and Infuse open it, Infuse at the place the member stopped
    And VLC opens it on iPhone and iPad, and is not offered on the desktop

  @playback/resume @web
  Scenario: A half-watched title resumes where the member stopped, with the time left
    Given a member who stopped a film or an episode part way, on the web or in a Jellyfin client
    When they open its page, the series' page, or its Continue watching card on Home
    Then the action reads Resume with the time left, naming the season and episode for a series
    And the web player starts where they stopped

  @playback/shared-progress @api
  Scenario: The web player and Jellyfin clients share one place in a title
    Given a film and a series in the library
    When a member stops the film part way in the web player, and an episode of the series in a Jellyfin client
    Then a Jellyfin client resumes the film there, and the web resumes the episode where the client stopped

  @playback/watched-past-nine-tenths @unit
  Scenario: Past nine tenths a title counts as watched
    Given a title with a known length
    When the player reports a position past nine tenths of it
    Then the title is marked watched, and a stop there starts it over next time
    And a series counts as watched when the series is marked or every catalogued episode is played

  @playback/watched-shared @unit
  Scenario: Watched is one mark for the web and Jellyfin clients
    Given a film and an episode in the library
    When a member finishes one in a Jellyfin client
    Then the web shows it as watched
    And marking one watched or unwatched on the web marks it played or unplayed in Jellyfin clients
