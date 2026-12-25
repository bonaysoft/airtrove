Feature: Instance
  The settings of the whole instance, kept on Admin › Instance, and the overview of how it fits together.

  @instance/site-origin-from-first-administrator @unit
  Scenario: The site address is the first signed-in administrator's until one changes it
    Given an instance with no site address fixed by its deployment and none saved
    When anonymous requests reach it, and then a signed-in administrator's request does
    Then each anonymous request uses its own address without saving it, the administrator's address is saved, and later requests on other hosts keep it

  @instance/site-origin-changed @api
  Scenario: An administrator changes the site address to another HTTPS address
    Given an instance whose site address the first administrator's visit set
    When an administrator saves another HTTPS address in Admin › Instance
    Then the instance uses it from the next request, and anything but an HTTPS address is refused

  @instance/site-origin-fixed-by-deployment @api
  Scenario: A site address fixed by the deployment cannot be changed
    Given an instance whose deployment fixes its site address
    When an administrator opens Admin › Instance
    Then the address is shown as set by the deployment and cannot be changed there

  @instance/site-address-warns-passkeys @web
  Scenario: Changing the site address warns that passkeys are bound to it
    Given an administrator on Admin › Instance
    When they change the site address
    Then they are warned that passkeys work only on the address they were made on, before it is saved

  @instance/settings-kept @unit
  Scenario: Instance settings are kept, and an invalid value saves nothing
    Given an administrator
    When they save the mail sender, the Trakt app, music tags or the Stremio stream limit
    Then each is kept, the Trakt client secret sealed and never shown back
    And an invalid value saves nothing

  @instance/settings-apply-at-once @api
  Scenario: A saved instance setting applies from the next request
    Given an administrator who saves the mail sender, the Trakt app and the Stremio stream limit
    When the next request comes in
    Then it uses them, without a redeploy

  @instance/secret-required @unit
  Scenario: An instance runs only on the secret its deploy set
    Given an instance whose Worker carries no CRYPTO_SECRET
    When it answers an API request
    Then the request fails with an error that names CRYPTO_SECRET, instead of the instance making a secret of its own

  @instance/secret-per-purpose @unit
  Scenario: Every purpose derives its own secret from the one the deploy set
    Given an instance whose Worker carries CRYPTO_SECRET
    When it answers requests
    Then the session, credential and download-reference secrets are each derived from it, differ from each other, and stay the same from one request to the next

  @instance/deploy-makes-missing-secret @unit
  Scenario: A deploy makes the secret a Worker does not carry
    Given a fork whose Worker carries no CRYPTO_SECRET, because it is new or because the secret was lost
    When it deploys
    Then the deploy makes a secret and sets it as CRYPTO_SECRET, and a later deploy keeps it

  @instance/stored-secret-removed @api
  Scenario: An upgrade removes the secret an old instance still keeps in its database
    Given an instance whose database still keeps a copy of its secret beside its settings
    When it is upgraded
    Then the upgrade succeeds, the copy is gone, and every other setting is unchanged

  @instance/deploy-without-r2 @unit
  Scenario: A deploy to an account without R2 leaves out the stream buffer instead of stopping
    Given a fork whose Cloudflare account has not enabled R2
    When it deploys
    Then the database and queue are created, the Worker is published without the stream buffer, and the deploy says how to add it

  @instance/deploy-with-r2 @unit
  Scenario: A deploy to an account with R2 gives the Worker the stream buffer
    Given a fork whose Cloudflare account has enabled R2
    When it deploys
    Then the stream buffer bucket exists with its one-day expiry, and the Worker is published bound to it

  @instance/streaming-state-shown @web
  Scenario: The instance settings show whether downloads play while they download
    Given an instance deployed with or without the stream buffer
    When an administrator opens Admin › Instance
    Then they see whether playing while downloading is on, and when it is off, that enabling R2 in Cloudflare and deploying again turns it on

  @instance/overview-marks-missing-setup @web
  Scenario: The overview shows each service's state and leads to setup for a missing one
    Given an instance with members and metadata sources, but no storage, download node or indexer
    When an administrator opens Admin › Overview
    Then each service it has shows its state with a link to manage it, and each member when they were last active
    And each missing service is marked as needing setup and links to its settings

  @instance/overview-shows-activity @web
  Scenario: The overview shows work as it happens
    Given recent service activity and a download reporting an upload to storage
    When the administrator watches the overview
    Then the latest activity is named and its connection briefly lights up
    And the upload connection shows activity while the task is transferring, and quiet connections stay still

  @instance/onboarding-status @api
  Scenario: Onboarding reports which setup steps are done and whether onboarding is still required
    Given a signed-in administrator
    When they read the onboarding status before and after configuring an indexer, a downloader, and a storage
    Then onboarding is required while the indexer or the storage is missing, and no longer required once both are active
    And the downloader's step is reported as done or not, without ever keeping onboarding required

  @instance/onboarding-downloader-prefers-hosted @web
  Scenario: Onboarding guides the administrator to connect a cloud account for hosted download first, with self-hosted as an alternative
    Given an administrator on the onboarding page with no downloader configured
    When they view the downloader step
    Then the official hosted downloader via cloud account connection is offered first
    And they can switch to joining a self-hosted download node instead

  @instance/onboarding-downloader-optional @web
  Scenario: The administrator leaves the downloader for later
    Given an administrator who has finished the indexer and storage steps, with no downloader configured
    When they reach the downloader step
    Then it says the step is optional and what works without a downloader
    And choosing to set it up later finishes onboarding, saying that requests wait for a downloader and where to add one

  @instance/onboarding-steps-in-order @web
  Scenario: Onboarding walks the administrator through the indexer, the storage, and the downloader in that order
    Given a new instance with none of the three steps configured
    When the administrator opens the onboarding page
    Then the indexer step is open and the steps after it cannot be opened
    And a step opens only once every step before it is done, so onboarding only moves forwards or back

  @instance/onboarding-adds-anynab @web
  Scenario: Onboarding adds an Anynab addon by its URL
    Given an administrator on the onboarding page with no indexer configured
    When they choose Anynab and give the addon's URL
    Then the form asks for exactly the settings the addon declares
    And adding it creates the same Anynab indexer Admin › Indexers would create

  @instance/onboarding-adds-newznab @web
  Scenario: Onboarding adds a Newznab indexer by its address and API key
    Given an administrator on the onboarding page with no indexer configured
    When they choose Newznab and give its address and API key
    Then adding it creates the same Newznab indexer Admin › Indexers would create

  @instance/onboarding-shows-what-is-configured @web
  Scenario: The onboarding page lists the indexers and storages the administrator has already added
    Given an administrator who has finished the indexer and storage steps
    When they open either step again
    Then every enabled indexer is listed with its provider, its endpoint, and its connection state
    And every enabled storage is listed with its name, kind, location, and connection state

  @instance/onboarding-rechecks-health @web
  Scenario: The administrator re-checks a configured indexer or storage from the onboarding page
    Given an administrator looking at a configured indexer or storage on the onboarding page
    When they ask to check it again
    Then its connection is probed and its state on the page updates in place

  @instance/onboarding-required-until-ready @e2e
  Scenario: A new instance stays in onboarding until an indexer and a storage are configured
    Given a newly created administrator with no downloader, indexer, or storage
    When they try to open another page in Airtrove
    Then they are kept on the onboarding page until they configure an indexer and a storage
    And once both are configured they can leave onboarding and open the app, with or without a downloader

  @instance/version-and-update-check @api
  Scenario: An administrator reads the running version and learns when a newer release is available, while members are refused
    Given a running instance whose upstream repository has a newer release
    When an administrator checks the instance version
    Then it reports the running version, marks an update as available with the latest release notes, and caches the upstream read
    And a member who is not an administrator is refused

  @instance/held-release-not-offered @unit
  Scenario: An instance whose build already has a release's changes is not told to update to it
    Given an instance built from the main branch after a patch release came out, with a lower version number than that release
    When an administrator checks the instance version
    Then no update is marked as available
    And an instance built from the main branch before that release is told of it

  @instance/update-notice-guides-sync-fork @web
  Scenario: Admin only says that an update is available, and a drawer shows what changed and how to update via Sync fork
    Given an administrator on Admin › Overview or Admin › Site when a newer release is available
    When they view the page
    Then a small mark beside the page's title or the running version says an update is available, and nothing else on the page mentions the release
    And opening it shows a drawer with the running and the newer version, the release's changelog as formatted text, and instructions to update with Sync fork so Workers Builds redeploys and applies migrations
