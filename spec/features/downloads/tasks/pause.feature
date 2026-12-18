Feature: Pausing and cancelling a download
  A member pauses a download and resumes it where it stopped, and a download paused past the
  instance's limit is cancelled.

  @downloads/tasks/pause/cancel-stage @api
  Scenario: A cancelled download has no transfer stage
    Given a download with a transfer stage
    When the member or the node cancels it
    Then the cancelled download has no transfer stage


  @downloads/tasks/pause/pause-resume @e2e
  Scenario: A member pauses a download and resumes it where it stopped
    Given a download running on a download node
    When the member pauses it
    Then it shows as paused and keeps what it downloaded
    When the member resumes it
    Then it continues where it stopped


  @downloads/tasks/pause/pause-offline @api
  Scenario: A member pauses a download while its node is away
    Given a download waiting for its download node
    When the member pauses it
    Then it shows as paused and stays paused when the node returns
    When the member resumes it
    Then it starts on the node


  @downloads/tasks/pause/cancel-paused @web
  Scenario: A member can cancel a paused download from Downloads
    Given a paused download on the Downloads page
    When the member cancels it
    Then the download shows as cancelled


  @downloads/tasks/pause/pause-limit @unit
  Scenario: A download paused too long is cancelled
    Given the instance's pause limit is 30 minutes
    When a download has been paused for longer than that
    Then it is cancelled
