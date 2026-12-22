Feature: Hosted download
  An instance connected to a cloud account gets an official download node while the account may
  use hosted download: the free allowance every account holds, a Pro license's, or a plan bought
  on its own. Its downloads run on hosted nodes the instance does not have to keep.

  @downloads/hosted/connect-account @web
  Scenario: An administrator connects the instance to a cloud account
    Given an instance that belongs to no account
    When an administrator chooses Connect account on Admin › License and approves the code it shows in the cloud
    Then the page shows the account the instance belongs to

  @downloads/hosted/disconnected-shown @web
  Scenario: An instance released from its account shows it is not connected
    Given an instance connected to a cloud account
    When the instance is released in the cloud and syncs
    Then Admin › License shows that it is not connected

  @downloads/hosted/already-connected @api
  Scenario: An instance that already belongs to an account cannot be connected again
    Given an instance connected to a cloud account
    When an administrator starts connecting it
    Then they are told it is already connected

  @downloads/hosted/downloader-provided @api
  Scenario: An instance whose account may use hosted download gets it without setting anything up
    Given an instance whose account may use hosted download, holding no license
    When the instance syncs
    Then it has hosted download, switched on, which administrators can see but not change or delete

  @downloads/hosted/service-removed @api
  Scenario: Losing hosted download fails its running downloads so they can run elsewhere
    Given an instance with hosted download and a download running on it
    When the instance leaves its account, or the account may no longer use hosted download, and the instance syncs
    Then hosted download is switched off, its node can no longer connect, and the running download fails with the reason so it can be retried on another node

  @downloads/hosted/refused-shown @api
  Scenario: A hosted node the cloud will not give is shown with the reason
    Given an instance whose account may use hosted download
    When the cloud will not give it a node because the account's allowance is used up, or the instance needs an account
    Then the sync succeeds and the license shows the reason
    And the next sync that gets a node clears it

  @downloads/hosted/no-node-reason @web
  Scenario: Hosted download says in words why it has no node
    Given hosted download whose node is not connected
    When the cloud reports why, for example because no node is free
    Then its card says why in the reader's language and that Refresh tries again
    And once a node connects the reason is no longer shown

  @downloads/hosted/usage-shown @web
  Scenario: Hosted download shows this month's usage against the account's allowance
    Given an instance whose account may use hosted download with a monthly allowance
    When an administrator opens Admin › Downloads
    Then hosted download shows the traffic used this month and the allowance left

  @downloads/hosted/waits-its-turn @api
  Scenario: A hosted download past the account's limit waits its turn instead of being refused
    Given an instance with hosted download whose account runs as many downloads as it may at once
    When a member starts another download on hosted download
    Then it is accepted and shown as queued with the reason, and nothing downloads yet
    And once its turn comes a hosted node takes it and it runs

  @downloads/hosted/direct-counted-apart @api
  Scenario: A direct hosted download starts while the account's torrents hold all their places
    Given an instance with hosted download whose account runs as many torrent downloads as it may at once
    When a member starts a song download, which the instance submits as a direct task
    Then it starts at once, because direct downloads are counted apart from torrents

  @downloads/hosted/runs-only-on-hosted-nodes @api
  Scenario: A hosted download starts only on a hosted node, and only while it waits
    Given a hosted download waiting for its turn
    When a node that is not a hosted node of the instance asks for it, or the download was withdrawn or moved
    Then it does not start on that node

  @downloads/hosted/stays-on-its-node @unit
  Scenario: A hosted download stays on the node that took it
    Given an instance with several hosted nodes
    When one of them takes a download
    Then the download runs there, and playing it while it downloads reads from that node

  @downloads/hosted/waits-again-without-node @api
  Scenario: A hosted download whose node goes away waits for another
    Given a hosted download a node took or was about to take
    When that node goes away or gives it back
    Then the download waits its turn again and runs once a hosted node takes it

  @downloads/hosted/requeues-while-cloud-running @api
  Scenario: A hosted download stays claimable when its node disconnects while the cloud still shows it running
    Given a hosted download running on a hosted node
    When the node disconnects before the cloud has released its place
    Then the instance accepts the cloud's running state and keeps the download waiting to be claimed
    And an in-flight progress message cannot overwrite a download waiting for submission back to running

  @downloads/hosted/node-reports-active-tasks @unit
  Scenario: A hosted node reports its active tasks when it greets the cloud
    Given a hosted node connecting to the hosted download service
    When the node sends its hello after starting or reconnecting
    Then the hello includes the list of tasks the node is currently running, empty when none are running

  @downloads/hosted/node-joins-on-request @unit
  Scenario: A hosted node joins the instance it is sent to
    Given a node run by the hosted download service
    When the service sends it an instance's join code
    Then it joins that instance and serves its downloads

  @downloads/hosted/node-runs-only-given-tasks @unit
  Scenario: A hosted node runs only the downloads it is given its turn for
    Given a hosted node joined to an instance's hosted download
    When the instance hands it a download directly
    Then the node refuses it and downloads nothing
    And when the download's turn comes, the node takes it from the instance and downloads it

  @downloads/hosted/stopped-with-reason @unit
  Scenario: A hosted download stopped because the allowance ran out shows why
    Given a hosted download running on a hosted node
    When the account runs out of this month's allowance and the download is stopped
    Then the node stops it and the instance shows it cancelled, because the allowance ran out

  @downloads/hosted/abort-delivered-on-reconnect @unit
  Scenario: A hosted node delivers a task abort after reconnecting to the instance
    Given a hosted download running on a hosted node whose session to the instance is disconnected
    When the account runs out of this month's allowance and the node stops the download
    Then the node delivers the abort and its reason once its session to the instance reconnects

  @downloads/hosted/abort-after-disconnect @api
  Scenario: An aborted hosted download ends cancelled with its reason after its node reconnects
    Given a hosted download whose node disconnected before reporting that the cloud aborted it
    When the node reconnects and reports the abort with its reason
    Then the download ends cancelled with that reason and is withdrawn from the cloud queue

  @downloads/hosted/abort-after-node-killed @unit
  Scenario: A hosted node that was killed deletes a paused download the cloud then cancels
    Given a hosted node killed while it held two paused downloads
    When it starts again and the cloud cancels one of them because it was paused too long
    Then the node deletes that download's files and tells the instance it was cancelled, with the reason
    And the other download keeps its files and continues from them

  @downloads/hosted/detach-after-node-killed @unit
  Scenario: A hosted node that was killed deletes an instance's downloads once it is detached
    Given a hosted node killed while it held paused downloads of two instances
    When it starts again and the cloud detaches one of the instances
    Then nothing of that instance's downloads is left on the node, also after another restart
    And the other instance's downloads keep their files

  @downloads/hosted/recovers-on-new-download @unit
  Scenario: Starting a new download triggers hosted download recovery when its node is offline
    Given an instance whose hosted download node is offline
    When a new download starts through automatic routing or directly on hosted download
    Then the instance asks the cloud to attach a hosted node again, throttled by a short cooldown
    And requeuing an in-progress download after a disconnect does not trigger that recovery

  @downloads/hosted/cloud-reads-every-download @unit
  Scenario: The cloud can read every download a hosted node runs as an aria2 client would
    Given a hosted node running downloads for the instances it has joined
    When the cloud asks it about them with aria2's read methods, several at once through system.multicall
    Then the node answers for every download it runs, with names, files and peers, under the cloud's own request ids

  @downloads/hosted/cloud-write-refused @unit
  Scenario: A hosted node refuses a change the cloud relays as an aria2 client
    Given a hosted node running a download
    When the cloud asks it to pause, remove or add a download with aria2's write methods
    Then the node refuses with an error, and the download keeps running as its instance assigned it

  @downloads/hosted/cloud-told-of-finished-download @unit
  Scenario: A hosted node tells the cloud when a download finishes
    Given a hosted node connected to the cloud and running a download
    When the download finishes
    Then the node sends the cloud aria2's notification that the download is complete
