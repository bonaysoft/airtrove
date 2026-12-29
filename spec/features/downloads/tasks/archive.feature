Feature: Archiving downloads
  A finished download files each piece of its release into the storage, on the work it matches, and
  leaves the rest out with its reason.

  @downloads/tasks/archive/film-stored @api
  Scenario: A finished film is stored in its own folder, without the release's extras
    Given a node that downloaded a film release holding the film, a sample and an info file
    When the download finishes
    Then only the film is stored, in the storage's films folder under its title and year, and the download completes


  @downloads/tasks/archive/season-pack-stored-per-episode @api
  Scenario: A finished season pack stores each episode in its season's folder
    Given a node that downloaded a release holding two episodes of a season
    When the download finishes
    Then each episode is stored under the series' title and year, in its season's folder, named by its episode
    And the download completes only once both are stored
    And its result names the season's first episode


  @downloads/tasks/archive/archive-one-pipeline @unit
  Scenario: Every kind of download is archived by identifying each file against the work
    Given finished downloads of a film, a season pack, an album and a book
    When each is archived
    Then every file is either placed on the work it was identified as, or left out with the reason it was not
    And a download with no file placed is refused, naming each file left out and why


  @downloads/tasks/archive/film-main-feature @api
  Scenario: A film release stores the film and leaves other videos out
    Given a node that downloaded a film release holding the film, a featurette outside an extras folder and an episode-named video
    When the download finishes
    Then only the film is stored under its title and year, and the download lists the other videos as left out with their reasons
    And a film split into parts such as CD1 and CD2 stores each part
    And a release whose film file names another film of another year is refused


  @downloads/tasks/archive/fake-film-refused @unit
  Scenario: A film file far shorter than the film is refused as a probable fake
    Given a finished film download whose video runs less than half as long as the film
    When it is archived
    Then nothing is stored, and the download fails saying how long the file and the film run
    And a film in parts is judged by the length of all its parts together
    And a file whose length cannot be read, a film whose length is not known and a film under 40 minutes are stored as before

  @downloads/tasks/archive/fake-film-saved-by-drive @unit
  Scenario: A film a drive saved by itself is judged by its length before it is filed
    Given a film that a drive saved without a node's upload, from a torrent's looked-up hash or from a share
    When its length can be read from the drive and is less than half the film's
    Then it is not filed, it is removed from a drive that can remove files, and the download or transfer fails saying how long the file and the film run
    And a film whose length cannot be read is filed as before
    And a torrent's film in parts is left to the node, which judges all its parts together

  @downloads/tasks/archive/fake-film-stored-anyway @web
  Scenario: An administrator stores a film that was refused as a fake
    Given a film download refused because its file is far shorter than the film
    When an administrator chooses to store it anyway
    Then the same release is downloaded again and stored whatever its length
    And other members see why it was refused, without that choice

  @downloads/tasks/archive/release-group-name-filed @unit
  Scenario: A media file named after its release group is filed
    Given a film download whose video file ends with its release group's name, such as -RARBG or -ETRG
    When it is archived
    Then the video file is filed instead of being left out as junk
    And sample and trailer files are still left out

  @downloads/tasks/archive/episodes-need-numbers @api
  Scenario: A season pack stores only the videos that carry an episode
    Given a node that downloaded a series release holding two numbered episodes and a video with no episode number
    When the download finishes
    Then the two episodes are stored in their season's folder and the unnumbered video is listed as left out
    And an anime release numbered by absolute episode is still stored


  @downloads/tasks/archive/left-out-files @e2e
  Scenario: A download's details say which files were left out and why
    Given a finished or refused download that left files out
    When a member opens its details
    Then each file left out is listed with its reason in the member's language


  @downloads/tasks/archive/manifest-retry @unit
  Scenario: Submitting a download manifest retries transient errors with backoff and fails immediately on a client refusal
    Given a downloader submitting a download manifest
    When the instance answers with a transient network or server error
    Then the manifest is submitted again with backoff
    And a definite client refusal fails immediately without retrying

  @downloads/tasks/archive/completed-no-stage @api
  Scenario: A completed download has no transfer stage
    Given a download whose files are being stored
    When its last file is stored, by an upload or because the storage already held it
    Then the download shows as completed with no transfer stage
    And a download with files still to store keeps its uploading stage


  @downloads/tasks/archive/upgrade-clears-completed-stage @api
  Scenario: Upgrading clears the stage of downloads that already completed
    Given downloads completed before the upgrade that still show an uploading stage, and stored files recorded without a file count
    When the instance is upgraded
    Then those completed downloads have no transfer stage, and downloads still running keep theirs
    And each file recorded without a file count counts as a download of one file, as before
