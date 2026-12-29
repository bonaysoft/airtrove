Feature: Cloud drives
  A connected drive receives files from download nodes and can expose share operations when the same authorization permits them.

  @cloud-drives/accounts @api
  Scenario: An administrator connects and renews a drive without disclosing the account
    Given an administrator with a cloud drive account
    When they connect it, test it, choose its library folder and later replace an expired sign-in
    Then the storage keeps the sign-in sealed and shows the administrator whether it works
    And a late refresh of the previous sign-in cannot replace the new account or mark it offline
    And a member cannot inspect or replace the account
    And the API refuses raw web sessions for every drive

  @cloud-drives/providers @unit
  Scenario: A drive can save a selection from its own service
    Given a drive whose storage authorization permits reading and saving shares
    When the drive is given a file from a share on that service to save to a library folder
    Then the service receives only those files and the library can list, organize and open the saved copies
    And a refused sign-in or inaccessible share never appears to be an empty directory or a successful save
    And a share that lapses after a number of days stays readable until it lapses, however the service counts its remaining time
    And a provider failure names its safe detail instead of only saying that the upstream is unavailable
    And a PikPak account counts as a member only while its Premium is running

  @cloud-drives/uploads @unit
  Scenario: Every connected drive accepts uploads from a download node
    Given a Quark, 115, Baidu, Aliyun Drive, 123 Pan, Tianyi, China Mobile, PikPak or Guangya storage
    When the node uploads a downloaded file to the drive
    Then the node receives only the authorization for that upload and the drive stores the complete file
    And a file whose ID or content digest conflicts with the upload receipt or node evidence stays out of the library
    And an interrupted upload never makes an incomplete file playable
    And a rejected part on China Mobile Cloud Drive keeps the file out of the library

  @cloud-drives/instant @unit
  Scenario: An ordinary upload skips the file bytes when the drive confirms it already has the content
    Given a node with a downloaded file and a drive that can reuse content
    When the drive checks the file's hashes and any additional proof that it requests
    Then the confirmed file is archived without uploading parts
    And a miss continues through ordinary part uploads while a refusal cannot be mistaken for a hit
    And a drive that reports it already has the content is asked to keep it at once, and its refusal continues as an ordinary upload

  @cloud-drives/instant-cross @unit
  Scenario: A drive reuses a file another provider lists by its known digests
    Given a drive that can reuse content by digest and a file whose digests another connected provider's share gives
    When the storage is asked to copy that file onto the drive
    Then the drive is sent every whole-file digest it asks for, confirms the hit, and the file is archived without reading its bytes
    And a hex digest is matched whatever case the share listed it in
    And a miss releases the temporary session and leaves nothing in the library
    And digests that do not cover what the drive asks for, or a proof request, never touch the destination
    And a drive that refuses the copy, such as for a file larger than it accepts, answers a refusal rather than a hit or a miss

  @cloud-drives/guangya-md5-reuse @unit
  Scenario: Guangya reuses a file of any size by its md5 alone
    Given a connected Guangya storage and a file of any size whose md5 is known
    When the file is to be saved to that storage
    Then Guangya is asked for it by md5 and size, and a file it already holds is archived without its bytes being read
    And a file it does not hold continues as an ordinary upload
    And a file a node uploads stays out of the library when Guangya lists it with other content than the node read

  @cloud-drives/digests @unit
  Scenario: A node computes the proof the drive requests from the actual file
    Given a file downloaded by the node
    When the destination requires a file digest, piece digests or a proof for a range of bytes
    Then the node reports only the requested evidence
    And for Quark it returns two samples of at most eight bytes each, bound to this upload
    And an incomplete file or invalid challenge is refused

  @cloud-drives/node @api
  Scenario: An ordinary download archives to the chosen drive
    Given a film requested with a cloud drive as the download destination
    When a download node reports its files, uploads them and finishes
    Then the film is in that drive at its library path and playable
    And no storage credential reaches the node

  @cloud-drives/copy @unit
  Scenario: The storage can copy selected files from its own service
    Given a connected drive and a link issued by the same provider
    When the storage is asked to inspect the share and save specific files
    Then it verifies their identity and size at the destination
    And it refuses unrelated hosts, unsafe paths, changed files and overwrites
    And retries reconcile earlier saves without making duplicate copies
    And after a lost save response, a matching name and size alone never authorize a rename

  @cloud-drives/setup @e2e
  Scenario: A drive appears among the ordinary destinations for a download
    Given an administrator with a drive account
    When they add the drive in storage settings
    Then they can choose it as a destination for downloads

  @cloud-drives/relay @api
  Scenario: A drive without delegated uploads accepts one authorized part through the instance
    Given a download to Baidu that missed rapid upload and requires an account token for each part
    When the node uses the grant for a single part
    Then the instance chooses a trusted Baidu host and streams that part with the account token
    And the grant cannot authorize another task, storage, upload, part index or length
    And a completed part, expired grant or ended task cannot be replayed
    And neither the node nor an error or redirect receives the account token

  @cloud-drives/stream @unit
  Scenario: A relayed upload has a bounded body
    Given the instance authorized one part of a known length
    When the node streams that part
    Then the instance forwards bytes as they arrive and aborts a short or long stream
    And a drive that provides an upload grant never uses the relay

  @cloud-drives/device @unit
  Scenario: A drive authorizes the instance by device code
    Given the administrator has an application on Quark, 115, Baidu, Guangya or China Mobile Cloud Drive
    When they approve access at the provider
    Then the instance keeps the renewable grant sealed and uses its current access token for storage operations
    And a refused, expired or unrelated approval grants no access
    And an administrator can import OpenList tokens with the matching Quark application signing credentials
    And only expired OpenList grants use the OpenList renewal service
    And Quark confirms the account on each new access token before the instance accepts it

  @cloud-drives/quark-large-file-playback @unit
  Scenario: A large file on Quark plays
    Given a film of several gigabytes stored on a Quark drive signed in through its web session
    When it is played
    Then Airtrove asks Quark for the file as Quark's PC client, which serves files above the web size limit, and streams it with the same headers

  @cloud-drives/quark-playback @unit
  Scenario: A film on Quark plays in the browser from Quark's own transcode
    Given a film stored on a Quark drive, which Quark serves to its account at full speed only as a transcode
    When it is played in Airtrove's web player
    Then Airtrove streams the best transcode the account may watch, as Quark's own page does
    And a file Quark has no transcode for is streamed as itself

  @cloud-drives/quark-free-playback @web
  Scenario: A free Quark storage warns the administrator that playback is low resolution
    Given a connected Quark storage whose account is on the free tier
    When an administrator opens Admin › Storages
    Then the tip of the card's Free badge explains that a free Quark account plays only low-resolution transcodes
    And a paid Quark storage, a Quark storage whose tier is unknown, and other free drives do not show that notice

  @cloud-drives/quark-hls-playback @unit
  Scenario: A film Quark streams only as HLS plays through Airtrove
    Given a film stored on a Quark drive, which Quark offers its account only as an HLS transcode
    When it is played
    Then Airtrove serves it as an HLS stream whose playlists, keys and segments are each fetched through Airtrove
    And Airtrove sends the account's sign-in only to Quark, and no address the player sees carries it or Quark's own links
    And a segment asked for after Quark's link has expired is fetched from a fresh link
    And a film Quark offers as an MP4 transcode streams as before

  @cloud-drives/uc-playback @unit
  Scenario: A film on a free UC account plays from the version UC lets it watch
    Given a film stored on a UC drive whose account is free
    When it is played
    Then a file whose link answers with its own size is streamed as itself
    And a file UC hands out an advert clip in place of is streamed from the best version the account may watch
    And a paying account whose link is the file itself is never sent to a transcode

  @cloud-drives/uc-playback-refused @api
  Scenario: What UC hands out in place of a film is never streamed
    Given a film stored on a UC drive whose account is free
    When UC offers no playable version of the film
    Then the film is not streamed as the clip UC hands out
    And the refusal is told on the web stream, the play address, Stremio and Jellyfin routes
    And a later request plays the film once UC offers a version it may watch

  @cloud-drives/stalled-connection-retried @unit
  Scenario: A film plays when the drive's nearest servers do not answer
    Given a film stored on a UC or Quark drive
    And the servers the drive first sends Airtrove to do not accept a connection
    When it is played
    Then Airtrove tries the drive's other servers within a few seconds, and streams from the first that answers
    And a slow answer that arrives in the meantime is still used
    And when none answers, the request fails within 15 seconds instead of hanging

  @cloud-drives/playback-line-chosen @unit
  Scenario: An administrator chooses the line a drive's files are played along
    Given a drive whose files play through Airtrove, from where the viewer is
    When the administrator chooses another playback line for it
    Then the next play reads the file along that line, either directly from the drive or through Airtrove from the chosen region
    And playing directly is refused for a drive whose links need its sign-in

  @cloud-drives/playback-line-tested @web
  Scenario: An administrator compares a drive's playback lines and switches to one
    Given a drive with a film in the library
    When the administrator opens its playback lines from the icon on its card, which tells direct from relayed, and starts the speed test
    Then the lines are timed five at a time from the administrator's own browser, and the fastest is marked
    And a line that fails or that the browser may not time says so, and the others are still timed
    And the drive changes to another line only when the administrator switches to it

  @cloud-drives/playback-line-sample @api
  Scenario: Timing a playback line reads a real file without changing the drive
    Given a drive with a film in the library
    When the administrator times one of its lines
    Then part of the drive's largest film arrives along that line, and the drive keeps the line it plays along
    And a member cannot time a line

  @cloud-drives/hls-parts-need-access @api
  Scenario: The parts of an HLS stream go only to someone who may play the film
    Given a film on Quark that Airtrove streams as HLS
    When a member plays it, or an external player opens its play address
    Then its playlist and each of its segments are served to them through Airtrove
    And without a session or a valid play address, nothing is served and nothing is fetched from Quark


  @cloud-drives/share-save-refusal-named @unit
  Scenario: A refused share save names what the drive said
    Given a drive that refuses to save a share's files
    When the save is refused or never confirmed
    Then the refusal names the drive's own answer, with a specific reason when it is out of space, the file is too large or the share has expired
    And no sign-in token or extraction code appears in it

  @cloud-drives/download-refusal-named @unit
  Scenario: A file a drive will not hand over names what the drive said
    Given a file on a drive that refuses to hand it over
    When the file is opened
    Then the refusal names the drive's own answer, without the account's sign-in

  @cloud-drives/refused-save-asked-again @unit
  Scenario: Retrying a share save the drive refused asks the drive to save again
    Given a share whose save the drive refused
    When the same release is brought in again
    Then the drive is asked to save the file again, and the work is filed once it accepts
    And a copy that is already at the destination is used instead of a second one

  @cloud-drives/unanswered-save-not-repeated @unit
  Scenario: A share save the drive never answered is not repeated while it may still finish
    Given a share save whose answer never arrived, and no copy at the destination
    When the same release is brought in again
    Then within an hour of that save the drive is not asked again
    And once the hour has passed the drive is asked to save the file again

  @cloud-drives/parts-follow-hash @unit
  Scenario: A film of many parts reaches a drive that checks each part against the bytes before it
    Given a drive, such as UC, that takes a part only with the state of the file's hash up to that part
    When a node uploads to it a film of many parts that the drive does not hold
    Then every part after the first is authorized with the hash state of the bytes before it
    And a part whose authorization is renewed carries the same state again

  @cloud-drives/parts-follow-hash-node-outdated @unit
  Scenario: A node too old to give the hash state of a part is told to update
    Given a drive, such as UC, that takes a part only with the state of the file's hash up to that part
    When a node that gives no hash state asks to send the second part of a film
    Then Airtrove authorizes no such part and says the node must be updated
