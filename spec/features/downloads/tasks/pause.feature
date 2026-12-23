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


  @downloads/tasks/pause/pause-while-saving @e2e
  Scenario: A download paused as its files start to be saved stays paused
    Given a download whose node has started to save its files
    When the member pauses it before the storage takes them
    Then it shows as paused and stays paused once the storage answers
    When the member resumes it
    Then the saving continues and the download completes


  @downloads/tasks/pause/pause-while-uploading @e2e
  Scenario: A download paused while its files are uploaded is saved once when resumed
    Given a download whose node is uploading its files
    When the member pauses it
    Then it shows as paused and the storage drops the unfinished upload
    When the member resumes it
    Then the files are uploaded again and the download completes with its files in the storage once


  @downloads/tasks/pause/finished-not-fetched-again @unit
  Scenario: A web download paused while its file is uploaded does not fetch the file again
    Given a web download whose file has arrived and is being uploaded
    When the member pauses it and resumes it
    Then the node uploads the file it holds, without asking the download's source for it again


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
