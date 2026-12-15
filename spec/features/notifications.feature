Feature: Notifications
  Every notification reaches the inbox of whom it concerns, opened from the bell in the top bar.
  Administrators also send notifications to channels (Telegram, Bark, WeCom, email, ntfy, Discord,
  signed webhooks) and choose which events go where; members bind their own channel to hear
  about their requests.

  @notifications/channel-test @unit
  Scenario: A configured channel receives a test notification
    Given an administrator who added a Telegram channel with a bot token and chat ID
    When they choose "Send a test" on it
    Then the bot sends a test message to that chat
    And the channel shows it is working, or the reason the channel refused it

  @notifications/channel-kinds @unit
  Scenario: Each kind of channel is sent in its own service's format
    Given a channel of each kind: Telegram, Bark, WeCom, email, ntfy, Discord and webhook
    When a notification goes to it
    Then each service receives the title and text in the request it expects
    And a service that refuses the message is reported with its reason

  @notifications/requester-ready @unit
  Scenario: The requester hears on their own channel when their request is in the library
    Given a member who bound their own channel and wants to hear when requests are ready
    And the matrix sends "Request ready" to the requester
    When the download that fulfils their request completes
    Then their own channel receives "Request ready" for that title

  @notifications/requester-declined @api
  Scenario: The requester hears why their request was declined
    Given a member with their own channel and a pending request
    When an administrator declines it with a reason
    Then a "Request declined" notification with the reason is sent to the member's channel

  @notifications/matrix-unchecked @unit
  Scenario: An event unchecked in the matrix is no longer sent
    Given a channel that gets "New request"
    When an administrator unchecks "New request" for that channel
    Then a new request is no longer sent to it
    And the matrix keeps the choice

  @notifications/webhook-signed @unit
  Scenario: Webhook deliveries are signed so the receiver can verify them
    Given a webhook channel, which Airtrove gives a signing secret
    When a notification is delivered to it
    Then the request carries X-Webhook-Timestamp and X-Webhook-Signature
    And the signature is the HMAC-SHA256 of "timestamp.body" with the secret, which the receiver can recompute

  @notifications/credentials-encrypted @unit
  Scenario: Channel credentials are stored encrypted and shown masked
    Given an administrator who added a channel with a credential (a bot token, a key, a webhook URL or signing secret)
    When the channel is saved and read back
    Then the credential is stored encrypted with the instance's credentials secret and decrypted only to send
    And it is shown masked as "••••" with its last four characters, and saving it left empty keeps it
    And a webhook's signing secret can be shown on request to set up the receiver

  @notifications/new-works @unit
  Scenario: A follow that tells sends one message for the new works a check finds
    Given a member following an artist, an author or a series to be told of new works
    When a check finds new works
    Then the member gets one "new works" message naming them, on the channels that take it
    And member channels saved before the event existed take it

  @notifications/new-works-over-five @unit
  Scenario: A new-works notification with more than five works states the full count and lists the first five
    Given a followed artist or author with more than five new works
    When the new-works notification is written in English or Chinese
    Then it gives the total number of new works, names the first five, and states how many more there are
    And five or fewer new works list every title without a remainder

  @notifications/new-episodes-hourly @unit
  Scenario: New episodes of one series within an hour arrive as one message
    Given a member following a season
    When three of its episodes arrive within an hour
    Then their inbox holds one unread "New episodes" message naming all three
    And their channel gets that one message an hour after the first episode

  @notifications/health-three-failures @unit
  Scenario: A health problem is told after three failed checks in a row, once
    Given a node, a storage or an indexer that keeps failing its checks
    When it fails the third check in a row
    Then the administrators are told once
    And they are told again only after it recovered and failed three times more

  @notifications/admin-page @web
  Scenario: Admin › Notifications shows the channels and the event × channel matrix
    Given an administrator with a Telegram channel and a webhook
    When they open Admin › Notifications
    Then each channel shows its status and "Send a test"
    And the matrix lists every event against each channel and the requester, and toggling a cell saves it

  @notifications/member-settings @web
  Scenario: A member binds their own channel and chooses what it tells them
    Given a member without a channel
    When they bind one under Settings › Notifications and choose the events
    Then the channel and the chosen events show there, with "Send a test" and "Unbind"

  @notifications/inbox-every-event @unit
  Scenario: Every notification reaches the inbox of whom it concerns
    Given a member with no channel bound, and two administrators
    When an event concerning the member happens, and an event for administrators happens
    Then the member's inbox gets the first and each administrator's inbox gets the second
    And this does not depend on channels or the event × channel matrix, which still decide what goes to outside channels

  @notifications/inbox-bell @web
  Scenario: The bell in the top bar opens the inbox
    Given a member with two unread messages and one read message
    When they open any signed-in page
    Then the top bar shows search and the bell, and the bell shows 2 unread
    And opening it lists the messages newest first with the unread marked, and choosing one opens the page it is about and marks it read
    And "Mark all read" clears the count, and a message that arrives while the page is open raises it without a reload

  @notifications/inbox-retention @unit
  Scenario: The inbox keeps 90 days and at most 500 messages
    Given a member with messages older than 90 days, and more than 500 newer ones
    When the maintenance run purges the inbox
    Then the old ones and those beyond the newest 500 are gone, and the rest stay

  @notifications/request-approved @api
  Scenario: A member is told their request was approved
    Given a member with a pending request
    When an administrator approves it
    Then the member's inbox gets "Request approved" for that title, opening My requests

  @notifications/sync-finished @unit
  Scenario: A member is told how a sync they asked for went
    Given a member with an import list and a connected account
    When a sync they started finishes: "Sync now", or the first sync after connecting or choosing playlists
    Then their inbox gets one message with how many works it added and requested, or why it failed
    And a scheduled sync tells them nothing

  @notifications/connector-expired @unit
  Scenario: A member is told once that a connected account needs signing in again
    Given a member with a Trakt account whose sign-in expired
    When its syncs keep failing for that reason
    Then the member is told once to connect it again, and not at each later sync

  @notifications/scan-finished @unit
  Scenario: The administrators are told what a storage scan found
    Given a scan of a storage
    When it finishes
    Then each administrator's inbox gets one message with how many files it added, updated, left unidentified and failed to read

  @notifications/metadata-refresh-finished @unit
  Scenario: The administrators are told when the metadata refresh they asked for is done
    Given an administrator who asked for every work's metadata to be read again
    When the refresh has read every work
    Then each administrator's inbox gets one message that every work was read again

  @notifications/background-task-failed @unit
  Scenario: The administrators are told when a background task they ran by hand fails
    Given a background task an administrator runs by hand from Admin › Background tasks
    When one of its steps fails
    Then each administrator's inbox gets a message naming the task and the steps that failed
    And a scheduled run that fails tells nobody, because Admin › Background tasks and the health alert already show it

  @notifications/matrix-fits-a-phone @e2e
  Scenario: A wide settings table scrolls inside its card, and the page stays the width of a phone
    Given an administrator on a phone-sized screen
    When they open the page that chooses which events go to which channels
    Then the table scrolls sideways inside its own card, and the page stays the width of the screen
