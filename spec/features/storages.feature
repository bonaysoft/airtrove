Feature: Storages
  Administrators connect the cloud drives and S3-compatible buckets the library is kept in.
  Download nodes upload every member's files to these storages.

  @storages/credentials-never-shown @api
  Scenario: A storage's credentials are kept sealed, never shown back or handed to a node
    Given an administrator who connects an S3-compatible bucket, ZPan, Google Drive, OneDrive or Aliyun Drive
    When the storage is saved, read back and used by a download node
    Then its keys and sign-in are stored encrypted, never shown, and never sent to the node
    And every other cloud drive keeps credentials out of responses, logs and grants, even when a relayed upload fails

  @storages/health-probed @api
  Scenario: An administrator checks whether a storage can be reached
    Given an administrator with a connected storage
    When they check its connection
    Then it says whether the storage answers, and an unreachable one is marked unhealthy

  @storages/zpan-authorized @api
  Scenario: ZPan is connected by authorizing Airtrove for one workspace
    Given an administrator who adds a ZPan storage
    When they authorize Airtrove in ZPan for one workspace
    Then the storage is saved for that workspace and keeps working as ZPan renews its sign-in

  @storages/google-drive-authorized @api
  Scenario: Google Drive is connected by authorizing Airtrove with a Google account
    Given an administrator who adds a Google Drive storage with an OAuth client of their own
    When they authorize Airtrove to use that Google account in the browser
    Then the account's refresh token is kept sealed with the storage, which then works like any other drive

  @storages/onedrive-authorized @api
  Scenario: OneDrive is connected by authorizing Airtrove with a Microsoft account
    Given an administrator who adds a OneDrive storage with an OAuth app of their own
    When they authorize Airtrove to use that account in the browser
    Then the account's refresh token is kept sealed with the storage, which then works like any other drive

  @storages/aliyundrive-authorized @api
  Scenario: Aliyun Drive is connected by authorizing Airtrove with an Aliyun Drive account
    Given an administrator who adds an Aliyun Drive storage with an Aliyun Drive open platform app of their own
    When they authorize Airtrove to use that account in the browser
    Then the account's refresh token is kept sealed with the storage, which then works like any other drive
    And testing the connection or browsing its folders before the storage is saved does not use up that sign-in
    And the storage keeps the newer sign-in Aliyun Drive hands back each time Airtrove renews its access

  @storages/aliyundrive-scanned @api
  Scenario: Aliyun Drive is connected by scanning a code, without an open platform app of one's own
    Given an administrator who adds an Aliyun Drive storage and has no Aliyun Drive open platform app
    When they scan the code Airtrove shows with the Aliyun Drive app and confirm
    Then the storage is connected through the online API whose address the form shows, OpenList's by default
    And the sign-in is kept sealed with the storage, and testing or browsing before saving does not use it up
    And each time Airtrove renews its access through that online API, the storage keeps the newer sign-in

  @storages/aliyundrive-files @unit
  Scenario: An Aliyun Drive storage stores, lists and opens files by their paths
    Given an Aliyun Drive storage whose library is a folder of its resource or backup drive
    When a download is archived to it, it is scanned, or a stored file is played
    Then files are written under their paths, folders are created as needed and a file already at a path is replaced
    And a scan finds every file under the library folder, and playback opens a link Aliyun Drive gives for the file

  @storages/parts-in-order @unit
  Scenario: A node uploads one part after another to a storage that accepts parts only in order
    Given a storage, such as Aliyun Drive, that accepts the parts of a file only in order
    When a download node uploads a large file to it
    Then the drive receives the parts one at a time in order, even on a regional line

  @storages/parts-in-order-restarted @unit
  Scenario: A node restarted in the middle of a file starts that file over at a storage that takes parts only in order
    Given a storage, such as Aliyun Drive, that accepts the parts of a file only in order and refuses a part it already holds
    When a download node that cannot resume a file, restarted while uploading the file to it, reports the file again
    Then Airtrove gives up the unfinished upload and opens a fresh one, so the node sends the file from its first part

  @storages/parts-in-order-resumed @unit
  Scenario: A node restarted in the middle of a file goes on from the parts the storage already holds
    Given a storage, such as Aliyun Drive, that accepts the parts of a file only in order and refuses a part it already holds
    When a download node restarted while uploading a file to it reports the file again
    Then Airtrove tells the node which parts the storage holds, and the node sends only the parts after them

  @storages/parts-in-order-node-outdated @unit
  Scenario: A node too old to send parts in order is told to update instead of failing part by part
    Given a storage, such as Aliyun Drive, that accepts the parts of a file only in order
    When a download node that cannot send parts one at a time finishes a download for it
    Then Airtrove opens no upload on the storage and the download fails saying the node must be updated

  @storages/aliyundrive-rapid-upload @api
  Scenario: A file Aliyun Drive already holds is stored by its content instead of uploaded
    Given an Aliyun Drive storage, and a download node that has downloaded a file the drive already holds
    When the node proves it holds the file's content
    Then Airtrove stores the file in the drive without the node sending its bytes

  @storages/folder-chosen @api
  Scenario: The library's folder is picked from the drive rather than pasted
    Given an administrator adding a cloud drive storage, with credentials the storage form has not saved yet
    When they browse the drive's folders and pick one
    Then the folders come from the drive itself, and the storage keeps the library in the one they picked
    And the folder of a connected storage is picked again through the sign-in kept with the storage, which is never shown nor sent to another address
    And only an administrator can browse a drive, and a drive that no longer accepts the sign-in answers with its own error

  @storages/folder-change-keeps-playing @api
  Scenario: Files already in the library play on after a Google Drive storage's folder changes
    Given a Google Drive storage with files in the library
    When an administrator chooses another folder for it
    Then the files already in the library still play on the web, in Jellyfin clients and in Stremio
    And new downloads go to the new folder
    And deleting a stored file deletes it from the folder it is in, never a file at the same path in the new folder
    And files that were in the library before keys named their folder play on in the same way
    And no page, notification or node is shown the folder's id as part of a path

  @storages/node-uploads-directly @api
  Scenario: A node uploads a download straight to the storage
    Given a storage of any kind and a download node that finished a download
    When the node stores the files
    Then it uploads them to the storage directly, in parts for a large file, and the download completes once the storage has them

  @storages/rearchive-replaces-file @unit
  Scenario: Archiving again replaces the file at the same path
    Given an archived film or episode in storage
    When a new download is archived to the same path
    Then that path holds one file with the new content
    And an interrupted upload leaves the previous content available

  @storages/zpan-quota @unit
  Scenario: A ZPan storage reports its total and used space
    Given a ZPan storage authorized to read its quota
    When Airtrove reads its storage usage
    Then the workspace's total and used space are reported
    And a workspace with no quota limit reports no total

  @storages/s3-capacity-limit @api
  Scenario: An S3 storage takes an optional capacity limit
    Given an administrator with an S3 storage, which reports no total of its own
    When they set a capacity limit, change it and clear it
    Then its usage reports that total while it is set, and none once it is cleared
    And only a positive limit, and only on an S3 storage, is accepted

  @storages/capacity-by-kind @web
  Scenario: Storage cards show what fills each storage
    Given an administrator with a drive that reports its quota and holds films, series, music, books and unidentified files
    When they open Admin › Storages
    Then each card shows the space each kind of content takes in its own colour, and the free space
    And the account and the folder each have their own place, with the folder written as one path
    And a storage that is nearly full or over its quota is marked, and a storage with unidentified files links to matching them

  @storages/add-guided @web
  Scenario: Adding a storage guides the administrator through their provider's setup
    Given an administrator adding a storage
    When they pick a cloud drive or an S3 provider, follow its setup guide, enter its credentials and choose a folder
    Then the storage is created with the provider's defaults and its connection is checked at once
    And the last step offers to scan the media already in it
    And ZPan is the first cloud drive, connecting to the official ZPan unless another address is set

  @storages/test-connection @api
  Scenario: The connection is tested with credentials the storage form has not saved yet
    Given an administrator adding a storage with unsaved credentials
    When they test the connection
    Then the credentials are probed without saving the storage, and the answer names what failed when it does

  @storages/test-connection-shown @web
  Scenario: The storage wizard shows the result of testing the connection
    Given an administrator adding a storage with unsaved credentials
    When they test the connection
    Then the wizard shows success, or the problem that failed

  @storages/rclone-import @web
  Scenario: Storage credentials are imported from an rclone configuration
    Given an administrator adding a storage
    When they paste an rclone configuration section for an S3 or cloud drive remote
    Then the provider is recognized, its name and credentials are filled in, and they go on to the connection step

  @storages/custom-directories @api
  Scenario: Each storage keeps its own media directory layout for archiving and scanning
    Given an administrator configuring a storage with custom folders for movies, series, music, ebooks and audiobooks
    When a download is archived to that storage or the storage is scanned
    Then archived files are placed under the configured folders and scanned files are classified using them
    And sharing a folder between movies and series or between ebooks and audiobooks is allowed
    And assigning music and audiobooks to the same folder is rejected

  @storages/routing-by-kind @api
  Scenario: Downloads route to a storage chosen per media kind
    Given an administrator with more than one enabled storage who assigns specific storages to movies, series, music, ebooks or audiobooks
    When a download starts without an explicit storage
    Then it targets the storage routed for that media kind
    And any unassigned kind or a kind whose routed storage is disabled or removed falls back to the default storage

  @storages/routing-and-edit-ui @e2e
  Scenario: Storages page separates storage cards from routing rules and offers a structured edit sheet
    Given an administrator on Admin › Storages
    When they switch between the Storages and Routing rules tabs or open the edit sheet for a storage
    Then the Routing rules tab lets them assign a storage for each of the five media kinds with a live path preview
    And the edit sheet matches the guided layout of the creation wizard, including custom media directories and credential updates

  @storages/edit-decluttered @web
  Scenario: Editing a storage shows only relevant controls and human-readable cloud folders
    Given an administrator with connected S3, ZPan, Google Drive, OneDrive or Aliyun Drive storages
    When they open the edit sheet for a storage
    Then cloud drives display the chosen folder name with a folder picker rather than raw IDs or paths
    And saved connection and OAuth credential details stay tucked behind an explicit edit control without raw refresh token, drive path, or tenant ID inputs
    And the folder picker opens at the current folder, and a drive that cannot be read shows its error and leaves the folder as it was
    And choosing another folder for a storage that holds files says, before saving, that existing files stay where they are and only new downloads go to the new folder

  @storages/new-credentials-after-new-secret @unit
  Scenario: A storage takes new credentials after the instance secret changed
    Given a storage whose saved credentials were sealed with an earlier instance secret
    When an administrator enters its credentials again
    Then the storage saves them and works, instead of failing on the credentials it can no longer read

  @storages/cookiecloud-from-wizard @web
  Scenario: CookieCloud is set up from the add-storage wizard wherever it opens
    Given an administrator adding a drive that signs in through CookieCloud, from the storages page or the setup guide
    When CookieCloud is not set up yet
    Then the wizard offers to set it up, opens its settings over the wizard and shows the drive as ready once synced

  @storages/stored-file-removed @api
  Scenario: An administrator deletes one stored file together with its library entry
    Given a library that holds a file of a storage
    When an administrator takes the file out of the library and asks for the stored file to be deleted too
    Then that one file is deleted from the storage, no other file or folder is, and its entry leaves the library
    And the next scan of the storage does not bring it back
    And a file the storage no longer holds still leaves the library
    And a storage that fails, or cannot delete a single file, keeps the entry in the library and tells the administrator why

  @storages/zpan-incremental @unit
  Scenario: An incremental scan reuses the ZPan library index
    Given a ZPan library that has been scanned once
    When a member adds or updates a file in an indexed folder
    Then the next incremental scan finds the change without walking the whole drive
    And files with unchanged versions need no new identification

  @storages/zpan-rescan @unit
  Scenario: A ZPan library can be scanned without a usable change history
    Given a ZPan workspace with expired or unavailable change history
    When the administrator scans the library
    Then Airtrove walks the folders to reconcile the library
    And a requested full scan still walks the folders
