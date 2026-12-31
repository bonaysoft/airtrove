Feature: Choosing how a download reaches a drive

  @upload-lines/choose @web
  Scenario: An administrator applies an upload line independently of playback
    Given a drive that supports a choice of upload line
    When the administrator compares lines from a selected download node and applies one
    Then the saved line is shown without changing the playback line
    And failed measurements cannot be mistaken for successful ones

  @upload-lines/route @unit
  Scenario: A file follows the selected line until it finishes
    Given an Aliyun, Quark or UC drive that uploads directly by default
    When the administrator chooses to send uploads through Airtrove or through a region
    Then new uploads send their parts along that line, even if the selection changes during the upload
    And only the granted part of the expected size can be sent to its assigned destination

  @upload-lines/measure @unit
  Scenario: A node tests a real upload without filing a movie
    Given an administrator has chosen a drive and a connected download node
    When the administrator tests an upload line
    Then that node sends test bytes to the drive along the chosen line
    And the result shows the time, speed and relay location when available or reports failure
    And the temporary upload is canceled without adding a library file

  @upload-lines/pipeline @api
  Scenario: A regional line accepts several parts of an Aliyun Drive file together
    Given a download node saving a file through a region to Aliyun Drive
    When the node sends up to four parts of at most eight MiB together
    Then the drive receives them in file order even if they arrive out of order
    And another file and playback can proceed independently

  @upload-lines/retry @api
  Scenario: An unconfirmed part holds its place
    Given a regional upload to Aliyun Drive
    When the drive refuses a part or the upload resumes after an interruption
    Then later parts wait for the missing part to succeed
    And the node only receives confirmation for parts accepted by the drive

  @upload-lines/fallback @unit
  Scenario: Other Aliyun Drive uploads keep their existing order
    Given a file sent directly, through Airtrove without a region, or with parts larger than eight MiB
    When the node starts the Aliyun Drive upload
    Then it sends one part at a time
