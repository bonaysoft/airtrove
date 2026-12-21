Feature: Retrying a failed download
  A download that failed shows why it failed and can run again in its place.

  @downloads/tasks/retry/retry-failed @web
  Scenario: A failed download shows why and can run again
    Given a download that failed while it was being stored
    When the member opens the Downloads page
    Then its card shows the reason it failed, with Retry and Remove


  @downloads/tasks/retry/retry-takes-over @unit
  Scenario: Retrying a failed download runs it again in its place
    Given a download that failed
    When the member retries it
    Then it runs again as a new download with the same release, node and storage, which takes over the request it fulfils, and the failed one is removed


  @downloads/tasks/retry/refused-when-storage-full @unit
  Scenario: Retrying a failed download is refused while its storage has no room
    Given a failed download whose target storage does not have enough free space for it
    When the member retries it
    Then no new download starts, the failed download stays in place, and the member is told the storage is full
