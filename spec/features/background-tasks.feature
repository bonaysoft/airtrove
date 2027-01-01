Feature: Background tasks
  Airtrove keeps its library, metadata and subscriptions up to date on a schedule.
  Administrators follow these tasks on Admin › Background tasks and run them by hand.

  @background-tasks/run-by-hand @e2e
  Scenario: An administrator runs a scheduled task by hand without moving its schedule
    Given an administrator on Admin › Background tasks
    When they run a task that is neither waiting nor running
    Then its latest result shows a manual run, and its next scheduled run stays where it was

  @background-tasks/follow-up-work-retried @unit
  Scenario: Work that follows a change is retried later without undoing the change
    Given a change, such as a removed member, that two pieces of follow-up work react to, the first of which fails
    When the change is made
    Then the change stands and the second piece of work runs
    And the failed one is run again later until it succeeds

  @background-tasks/stopped-scan-resumed @unit
  Scenario: A storage scan whose worker stopped is taken up again within half an hour
    Given a storage scan that is still marked as running although its worker stopped
    When the next half-hourly pass runs
    Then the scan goes on from the last page it finished
    And a scan whose worker is still at work is left alone
    And a scan that is stopped again and again ends as failed and says that it was interrupted

  @background-tasks/stopped-scan-woken @unit
  Scenario: Starting or canceling a scan whose worker stopped takes effect at once
    Given a storage scan that is still marked as running although its worker stopped
    When an administrator starts a scan of that storage or cancels the stopped one
    Then the stopped scan is taken up at once, to go on after a start or to end as canceled after a cancel

  @background-tasks/skip-idle @unit
  Scenario: Empty scheduled work leaves no run in the task history
    Given no requests, notifications, subscriptions, downloads, subtitles or artwork due for attention
    When the half-hourly schedule runs
    Then those idle tasks create no new runs and periodic health checks still run

  @background-tasks/due-work @unit
  Scenario: Scheduled work still runs when due
    Given work due for processing or recovery
    When the half-hourly schedule runs
    Then the due work runs and unfinished jobs are still recovered
    And administrators can still run tasks by hand
