Feature: Requests
  Members ask for films, seasons, albums, songs and books. A request is approved by an
  administrator or automatically, and then fulfils itself: the rules pick a release and it downloads.

  @requests/create @web
  Scenario: A user requests something they want
    Given an authenticated regular user
    When they choose Request on a film's page or use New request
    Then the request appears in their list as pending
    And the page confirms it once the work shows as requested, without waiting for their lists to reload
    And requesting the same item again while it is open is refused with a message

  @requests/one-per-work @unit
  Scenario: A work has one open request, whoever made it
    Given a member has requested a film, a season, an album, a song or a book
    When another member opens that work
    Then they see where the request stands, Waiting for approval, Waiting for release or downloading, and cannot request it
    And a request they send for it anyway is refused as already open
    And only the requester or an administrator can withdraw it, and My requests lists it only for the requester
    And once it is rejected or withdrawn, the work can be requested again

  @requests/marks-list @unit
  Scenario: Requesting a work marks it on the requester's own list
    Given a member who has not marked a work
    When they request a film, a season of a series or a book
    Then the film, the series or the book is marked wanted on their list
    And when they request an album or a song, it is liked
    And a work they had already marked, as wanted, watched or liked, keeps its mark
    And nothing is marked on another member's list

  @requests/reads-work-once @api
  Scenario: A request is recorded at once, and its work is described afterwards from one read of its details
    Given a member requests a work the library does not hold yet
    When the request is made
    Then it is answered without waiting for the metadata service
    And the work's details are then read once in the background, after which the request names it, the work is marked on the member's list without being read again, and the request waits for approval or looks for a release as before
    And while the work is being described, asking for it again is refused as already open, and the work shows as requested
    And when the metadata service is busy or cannot read the work, describing it is tried again later
    And a request for a work the metadata service does not know, or that turns out to have another open request once described, is refused with that reason, and its member is told, naming an unknown work as such

  @requests/unidentified-item @unit
  Scenario: Requests for works the catalog cannot name yet are left out of My requests
    Given a member has a request for a work the catalog cannot name yet, and other requests it can name
    When they open My requests
    Then their other requests are listed and counted
    And the request the catalog cannot name is left out, on every page

  @requests/visibility @web
  Scenario: Users see their own requests and administrators see all
    Given requests from several users
    When a regular user opens Requests
    Then they see only their own requests, without approval actions or the all users / mine switch
    And an administrator sees every user's requests

  @requests/approve-reject @web
  Scenario: An administrator approves or rejects a pending request
    Given a pending request from a regular user
    When an administrator approves it
    Then it becomes approved and the pending badge in the sidebar goes down
    And when an administrator rejects another request with a reason, the requester sees that reason

  @requests/fulfil @unit
  Scenario: A request completes when its download completes
    Given an approved request
    When an administrator starts a download from that request and the download completes
    Then the request becomes completed

  @requests/fulfilment-failure @unit
  Scenario: A member can tell when fulfilment fails before the download starts
    Given an approved request whose fulfilment fails before starting a download
    When the member checks the request after a failed attempt
    Then the request shows a failure and explains that the download could not start
    And a later successful attempt clears the failure

  @requests/fulfilment-failure-message @web
  Scenario: A member sees a fulfilment failure in their language
    Given an approved request whose download could not start
    When the member opens their requests
    Then the request shows the failure message in their language

  @requests/waits-for-downloader @unit
  Scenario: A request that needs a downloader the instance does not have says so
    Given an approved request and an instance on which no downloader has been set up
    When a release that has to be downloaded is found for it
    Then the request says that no downloader is set up, and is searched again only after the rules' interval

  @requests/waits-for-downloader-shown @web
  Scenario: A request waiting for a downloader tells an administrator where to add one
    Given a request that could not start because no downloader is set up
    When its requester or an administrator reads it
    Then they see that reason in their language
    And an administrator also gets a link to Admin › Downloads

  @requests/resumes-with-downloader @api
  Scenario: Requests held up for want of a downloader resume once one is set up
    Given approved requests that could not start because no downloader was set up
    When a download node of the instance connects
    Then those requests are searched again at once, without anyone retrying them
    And requests waiting for another reason keep their next search

  @requests/reopens-without-file @unit
  Scenario: A completed request reopens when the library no longer holds what it got
    Given a completed request whose file is removed from the library
    When another format of the same work is still held
    Then the request stays completed
    And when nothing it was completed by is held any more, it is open again and waiting for a release
    And losing the last track of an album or the only audio copy of a book also reopens the corresponding request

  @requests/completes-after-filing-retry @unit
  Scenario: A request still completes when filing its download had to be retried
    Given an approved request whose download finished
    And filing the downloaded file fails the first time
    When the filing is retried and succeeds
    Then the request is completed and its requester is told once

  @requests/auto-fulfil @unit
  Scenario: An auto-approved request starts downloading the release the rules choose
    Given a member whose requests are approved automatically, and indexers that find releases for a film
    When the member requests the film
    Then the request is approved without an administrator
    And the download of the release the fulfilment rules choose starts for the member, with nobody stepping in

  @requests/release-names-the-work @unit
  Scenario: A request is fulfilled only by a release of the work asked for
    Given an album or a book someone asked for
    When the indexers answer with releases of other works and with one of the work itself
    Then only the release of the work itself is taken
    And a sequel or collection does not qualify merely because it mentions the requested title
    And a source rejected for containing the wrong files is not automatically chosen again for that request
    And when none of them is of that work, the request waits as it does when nothing acceptable was found

  @requests/other-names @unit
  Scenario: A work named in Chinese is also searched by its other names
    Given an album or a book whose title or creator is written in Chinese
    When its request is searched
    Then the indexers are also asked for it by the Latin names the catalog knows for its creator and title, and in the other Chinese script
    And a release that names it in any of those names, in either Chinese script, fulfils it

  @requests/romanized-book-titles @unit
  Scenario: A book catalogued under a romanized title is also searched by its real titles
    Given a book whose catalog title spells its original title in Latin letters, such as "Hong lou meng"
    When its request is searched
    Then the indexers are also asked for it by its title in its own script and by its English title, in no more than three further searches
    And a release that names it by one of those titles and by its author fulfils it
    And the downloaded file that names it so is filed with the book, under the catalog's title

  @requests/loose-edition-title @unit
  Scenario: A title that only one odd edition carries is not taken for the book's title
    Given a book catalogued under a romanized title, with an edition whose title no other edition in its language shares
    When a release or a file is named by that odd title
    Then it is not taken for the book
    And neither is one named after a single volume of the book

  @requests/release-not-another-version @unit
  Scenario: An album request requires the requested version
    Given an album someone asked for
    When the indexers offer an instrumental, karaoke, live, remix or acoustic version of that album
    Then it is refused as another version, and the request waits for the album itself
    And asking for the instrumental edition itself is fulfilled from such a release

  @requests/approval-fulfils @api
  Scenario: Approving a request hands it to automatic fulfilment
    Given a pending request from a member
    When an administrator approves it
    Then automatic fulfilment is asked to find its release

  @requests/reapproval-searches-now @api
  Scenario: Approving an approved request that is not downloading searches it now
    Given an approved request waiting for its next search, whose earlier download finished
    When an administrator approves it again
    Then its waiting state is cleared and automatic fulfilment is asked to search it now

  @requests/wait-and-retry @unit
  Scenario: A request with no acceptable release waits and is searched again
    Given an approved request for which no release passes the rules
    When it is searched
    Then it waits for a release and is searched again after the rules' interval
    And once a release passes the rules at a later search, its download starts

  @requests/waiting-says-why @unit
  Scenario: A request whose releases all fail the rules says which rules turned them down
    Given an approved request whose search found releases, none of which passes the rules
    When it is searched
    Then it records how many releases were found and the rules that turned them down, the most common first
    And a release that can be fetched through its torrent file link is turned down for the rule it fails, not for lacking a magnet link

  @requests/manual-pick @api
  Scenario: An administrator picks a release by hand for a request that could not be fetched
    Given an approved request that is waiting for a release
    When an administrator searches by hand and picks one of the releases found
    Then that release downloads for the request, and the requester owns the download

  @requests/my-requests @web
  Scenario: My requests groups requests by where they stand
    Given a member with requests on the way, recently added and not approved
    When they open My requests
    Then each tab's requests are shelved by kind, films and series, music, then books, each in its own artwork's shape
    And each card names its state in a badge on the artwork, then what it is: its kind, or the format of a book requested for one format, season, year and whether it is followed
    And one line under it says what the badge leaves out: when it tries again or why it waits, why it failed, how much has arrived, when it was added or refused, or else when it was asked for
    And a request that can be watched has the round play button of every card, and a downloading one shows its progress
    And the card has no other buttons: retrying, withdrawing and cancelling are not done from here
    And a request waiting for a release says so

  @requests/upload-progress-shown @web
  Scenario: A request whose files are being stored shows how much is uploaded
    Given a member's request whose download has finished and is uploading to its storage
    When they open My requests
    Then it says it is uploading, with the share, the bytes and the speed of the upload, not the finished download's 100%

  @requests/cancel @api
  Scenario: Cancelling a downloading request stops its download and withdraws it
    Given a request whose download is running
    When the requester cancels it
    Then the download is cancelled and the request is withdrawn

  @requests/remove-fulfilled @api
  Scenario: A fulfilled request is removed from Requests, leaving the media and its downloads
    Given a member with a request whose download completed and filed the work into the library
    When the member removes it
    Then the request leaves their Requests, while the work, its download and its play state stay
    And only the requester can remove it, and their other requests are untouched

  @requests/remove-from-card @web
  Scenario: A member removes a fulfilled request from its card on My requests
    Given a member on My requests with a fulfilled request
    When they choose Remove on its card
    Then a confirmation says only the request leaves the list, and once confirmed the card disappears while their other requests stay

  @requests/cancel-every-download @e2e
  Scenario: Cancelling a season request stops every download started for it
    Given a season request with a season pack and single episodes downloading for it
    And another request for the same series with its own download
    When the requester cancels the season request
    Then every download started for it is cancelled and the request is withdrawn
    And the other request's download keeps running

  @requests/season-airs @unit
  Scenario: A season request fetches episodes as they air and completes when the season ends
    Given a season request with aired episodes that are not in the library
    When it is searched
    Then a download starts for each missing aired episode the rules accept
    And the next air date is kept for My requests
    And the request stays open while the season airs, and completes once the season has ended and the library holds every episode

  @requests/upgrade @unit
  Scenario: A title in the library is upgraded up to the rules' ceiling
    Given upgrades are on, and a completed request fulfilled below the ceiling
    When a release of a higher tier, not above the ceiling, appears
    Then its download starts for the request, and a title already at the ceiling is never searched again

  @requests/upgrade-format @unit
  Scenario: A held album or book is upgraded to a better format, up to its ceiling
    Given upgrades are on, with a ceiling for music and for ebooks
    When an album or a book already held in a lower format is searched again
    Then a copy in a better format, not above the ceiling, is fetched for the request

  @requests/get-series @web
  Scenario: Requesting a series asks which seasons, and follows an airing one
    Given a member on a series page
    When they choose Request
    Then a dialog lists the aired seasons, all chosen except those already in the library or asked for
    And its button names how many seasons and episodes it gets
    And an airing series offers Follow, on by default, which follows the series to be told of its new seasons; an ended series, or one the member follows already, does not
    And the dialog says whether the request starts at once or waits for an administrator's approval
    And once confirmed, one request per season is made, and the series page and My requests show it at once

  @requests/own-policy @api
  Scenario: A member reads whether their requests are approved automatically
    Given a member without automatic approval and an administrator
    When each reads their own approval policy
    Then the member's requests need approval and the administrator's do not
    And once an administrator turns on automatic approval for the member, the member's policy says so

  @requests/withdraw-on-member-removed @api
  Scenario: Removing a member withdraws their open requests so others can ask
    Given a member who has an open request for a film or a season
    When an administrator removes that member
    Then their open requests are withdrawn at once
    And another member can request that film or season without waiting 30 days

  @requests/shared-status @web
  Scenario: A work requested by another member shows its request status without claiming it as yours
    Given a member has a pending request for a film and for season 1 of a series
    When another member requests that film again, opens its page, or opens season 3 of that series
    Then the refusal and the waiting hint say the work is already requested and waiting, without claiming the request was theirs
    And season 3 shows its own state rather than season 1's waiting status, while season 1 shows waiting for approval

  @requests/metadata-unavailable @api
  Scenario: Following an artist or author whose details cannot be read tells the member to try again
    Given the metadata service cannot read an artist's or author's details right now
    When a member follows that artist or author
    Then they are told details could not be read and to try again shortly

  @requests/source-off-or-unknown @unit
  Scenario: A request that cannot read its item says whether its source is off or the id is unknown
    Given a member requests an item whose metadata source is turned off, or an id the source does not have
    When the request cannot read the item
    Then a turned-off source tells the member it is off and where to turn it on
    And an unknown id says the id may be stale and keeps the source's own message

  @requests/share-outranks-torrent @unit
  Scenario: A matching share on the member's own storage is transferred before a torrent is downloaded
    Given a member requests a film whose rules accept 4K and 1080p releases, on an instance whose download nodes are offline
    When the indexers first find a matching 4K torrent and a later search finds a matching 1080p share on the member's own storage
    Then the share is transferred onto that storage and filed into the library, and no download is dispatched for the film
    And the request completes

  @requests/share-same-rules @unit
  Scenario: A share is held to the same rules as any release and transferred into the target storage
    Given a film request whose rules accept a range of tiers and require subtitles
    When the indexers answer with shares of another work, a share above the wanted tiers, a share without the required subtitles and one matching share
    Then only the matching share is transferred, into the request's target storage
    And the others are recorded as the rule that turned them down

  @requests/share-transfer-resumes @unit
  Scenario: A share transfer that lost its result resumes and files the work once
    Given a matching share whose transfer was submitted but whose result is unknown
    When the request is searched again
    Then the transfer resumes and verifies what it already saved, the work is filed into the library once, and the request completes without downloading

  @requests/share-falls-back @unit
  Scenario: A request falls back to a torrent or file when no share can be transferred, and keeps a share's extraction code private
    Given a film request whose shares cannot be transferred or which finds no share
    When it is searched
    Then a torrent or HTTP release fulfils it as before
    And on an instance whose storage cannot transfer a share, a request that finds only shares waits as it does when nothing acceptable was found
    And a share's extraction code never appears in a log, and in a response only in an administrator's manual search result

  @requests/share-passcode-sealed @api
  Scenario: A share's extraction code is stored only encrypted
    Given a share with an extraction code that a search lists or a request transfers
    When Airtrove keeps the search and the transfer
    Then the database holds the extraction code only encrypted, and the transfer and a share picked from the search still open the share with it
    And an extraction code an earlier version stored in plain text is encrypted once by the download-queue maintenance

  @requests/ingest-action-table @unit
  Scenario: A request brings in its releases through one table ordered by cost, and a failed item gives way to the next
    Given a film request whose candidates are a share on the target drive, a share on another drive whose known digests cover what the target asks for, and a torrent
    When the candidates are ranked
    Then each candidate gets the one action it can take on the target: a transfer for the same-drive share, an instant copy for the other-drive share and a download for the torrent
    And the table lists transfers first, then instant copies, then downloads, each tier in the order the rules prefer
    And when an item fails, whether its transfer fails, its instant copy misses or the target drive refuses it, the request goes on to the next item of the table rather than to another way of bringing in the same share
    And a share is never downloaded from a cloud drive: a share the target can neither transfer nor copy by digest is left out

  @requests/cross-disk-instant @unit
  Scenario: A share on another drive is copied by its known digests before a download
    Given a film request whose rules accept 4K and 1080p releases, on an instance whose target storage is a different provider than the shares
    When a same-drive share fails to transfer and a 1080p share on another connected drive is known by the whole-file digests the target asks for
    Then the 1080p share is copied onto the target storage by those digests and filed into the library with no download dispatched, before a 4K torrent is downloaded
    And a cross-drive share whose instant copy misses falls through to the next item before any download starts
    And a share's own digests start an instant copy only when they include every digest the target asks for, so never for a target that also asks for digests of parts of the file

  @requests/share-digest-trust @unit
  Scenario: Only digests a drive reports as the file's own content can start an instant copy
    Given connected drives whose shares report digests, one of which reports an md5 that is not the md5 of the file's content
    When a share of that drive is ranked for a target that asks for an md5
    Then it is not offered as an instant copy and no copy is tried with its digest
    And a UC share, whose listing carries no md5, is offered for a target that asks only for an md5, and its files' md5 is read from the share only when the copy is tried, under the same share session as its listing

  @requests/cross-disk-instant-refused @unit
  Scenario: A cross-drive copy that cannot complete ends as a failed attempt that says why
    Given a share on another drive brought in by hand onto a target drive
    When the target drive refuses the copy, such as for a file larger than it accepts, or the share gives no digest for its file
    Then the attempt is recorded as failed rather than left transferring
    And the answer names the reason, so a refusal or a missing digest is not reported as content the target lacks
    And a refusal met by a request's automatic search counts as that item failing, so the search goes on to the next item instead of stopping

  @requests/cross-disk-instant-resumes @unit
  Scenario: A cross-drive share transfer that was interrupted resumes without rewriting the files it already confirmed
    Given a film request whose cross-drive share was partially transferred before its result was lost
    When the request is searched again
    Then the transfer resumes, reusing the files it already confirmed, and files the work once without a download

  @requests/cross-disk-instant-partial-miss @unit
  Scenario: A multi-part share whose later part misses keeps the parts already on the target and waits instead of downloading
    Given a film request whose multi-part cross-drive share has one part on the target and a later part the target does not hold
    When the request is searched
    Then the transfer keeps the confirmed part and records the missing one, and the request waits without downloading the whole film
    And when the request is searched again after the missing part reaches the target, it reuses the confirmed part and files the work once without a download

  @requests/season-share-episodes @unit
  Scenario: A season share moves only the episodes the season still needs
    Given a season request with some episodes aired, some held, one on its way and others not yet aired
    When a share of the whole season is found, holding other seasons, wrong episodes, samples and files that are not video too
    Then only the aired episodes that are neither held nor on their way are moved onto the storage and filed
    And every other file of the share is left out

  @requests/season-mixed-routes @api
  Scenario: A season is gathered from same-drive shares, other-drive shares and a download, and a retry moves nothing twice
    Given a season request for ten aired episodes, with a share on the member's own drive holding six, a share on another connected drive whose content the target holds for three, and a torrent for the last
    When the request is searched, and one episode fails to move on the first search
    Then the episodes that moved are filed, and only the failed episode and the last are searched for again
    And on the next search the failed episode moves, the last is downloaded alone, no file already moved is moved again, and the request completes once the library holds the season

  @requests/season-pack-waits @unit
  Scenario: A season pack never takes the place of episode shares, and is not downloaded again for what is already here
    Given a finished season whose whole-season torrent is found before its episode shares
    When the request is searched
    Then the shares are moved first and the torrent is not downloaded
    And for the episodes still missing, a torrent or file holding the whole season is passed over so nothing held is downloaded again

  @requests/season-search-once @unit
  Scenario: A season search stops once it has enough, asks no torrent source when shares fill the season, and never asks for the same page twice
    Given a season request on an indexer that answers both shares and torrents
    When the shares found fill every missing episode
    Then no torrent search is made and share pages stop being read once every missing episode has a share
    And when episodes are searched one by one, a page already read in the same search is not asked for again

  @requests/manual-ingest-methods @web
  Scenario: A search by hand offers each release to the drives that can take it, naming how, without claiming a hit
    Given an administrator searching by hand for a film request on an instance with several drives that can take shares
    When results arrive batch by batch
    Then there is no drive to choose above the results, and the matching list puts first what the drive an automatic search would use can take, in the order it would bring them in
    And each release's button lists the drives that can take it, each named with its action, such as a transfer to one drive or an instant copy to another
    And the drive an automatic search would use comes first in that list when it can take the release, and otherwise the drive whose action costs least
    And no release is called an instant hit before it is tried, and searching writes nothing to a drive

  @requests/manual-ingest-chosen-only @api
  Scenario: A release picked by hand is brought in only the way chosen, and a failure picks no other version
    Given an approved film request and the shares an administrator found for it by hand
    When the administrator transfers one share onto its own drive or tries an instant copy of another onto a drive they pick
    Then only that share is brought in, that way, onto the chosen drive, and a transfer that succeeds completes the request
    And a share that fails is reported with its reason, and no other release is transferred or downloaded in its place

  @requests/manual-ingest-attempts @api
  Scenario: An administrator sees what was tried for a request and why it fell back, while a member sees only how it stands
    Given a film request whose same-drive transfer, cross-drive instant copy and download were each tried
    When an administrator opens its attempts
    Then each attempt shows how it was tried, the release, the drive, how it ended and why it failed
    And a member cannot read the attempts, and their view of the request carries no share link, extraction code, indexer or reason

  @requests/manual-search-same-plan @api
  Scenario: A manual release search asks what the automatic search asks
    Given a film, series, song, album or book with a search plan
    When an administrator searches its releases by hand
    Then the indexers are asked the same queries the automatic search would ask for it
    And its results are judged against the same title and creators

  @requests/manual-search-shares @web
  Scenario: A search by hand asks for shares for a film or a season, from its page or its request
    Given an administrator on an instance whose indexer offers shares
    When they search by hand for a film or a season, from the title's page or from its request
    Then shares are listed beside torrents and files, each offered to the drives that can bring it in

  @requests/manual-share-page-link @web
  Scenario: A share found by a manual search opens on its drive
    Given a manual search that lists a cloud-drive share
    When the administrator looks at the result
    Then the drive's name opens the share's page on that drive, with its extraction code shown when the share has one
    And no separate link to the share or to the source page is shown beside it

  @requests/share-search-scope @unit
  Scenario: Shares are asked for only on the drives the instance can bring them in from
    Given an instance whose storage transfers shares of its own provider and copies others by their known digests
    When shares are searched for, automatically for a request or by hand from a title page
    Then the indexer is asked for exactly the drives a share could be brought in from, on cloudshare searches only
    And an indexer that can narrow that kind of search to drives is asked for those drives, and its answer is kept as it is
    And shares from an indexer that cannot are kept only when they are on those drives
    And a request whose instance can bring in no share does not search for shares

  @requests/movie-share-search-stops @unit
  Scenario: A film's share search stops at the first batch that yields a share it can bring in
    Given an indexer that answers shares in batches
    When a film request's first batch holds a matching share its storage can transfer
    Then no further batch is read and the share is brought in

  @requests/manual-ingest-order @unit
  Scenario: A search by hand lists releases in the order an automatic search would bring them in
    Given rules that accept 4K and 1080p, a drive that transfers shares of its own provider and reuses others by digest
    When a 4K torrent, a 1080p share on another drive, a 1080p share on the drive's own provider and a 720p torrent are ordered for that drive
    Then the own-provider share comes first, the other-drive share second and the 4K torrent third, each showing its resolution, and the 720p torrent is turned down by the rules
    And an automatic search over the same releases brings in the first one

  @requests/manual-ingest-without-request @api
  Scenario: A share found on a title's page is brought in without a request
    Given an administrator who found shares by hand on a film's page
    When they bring one onto a drive, by the way they choose
    Then that share is brought in that way and filed into the library, and no request is created or changed
    And a share that fails is reported with its reason, and a member cannot bring in a share this way

  @requests/manual-share-search-unavailable @web
  Scenario: A search by hand says when shares could not be searched
    Given an instance whose indexers do not offer shares, or whose share search fails
    When an administrator searches a film by hand
    Then torrents are listed as before and a notice says shares were not searched, and why

  @requests/transfer-failure-named @unit
  Scenario: A failed share transfer keeps the drive's own answer
    Given a share transfer the drive refused
    When an administrator looks at the attempt
    Then it shows the failure's reason with the drive's own answer
    And the refusal is logged without the share link or extraction code
