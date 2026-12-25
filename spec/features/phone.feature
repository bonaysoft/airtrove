Feature: Phone
  Airtrove is used on phones and tablets as well as on desktop, so a phone's own browser behaviour never gets
  in the way of using it.

  @phone/typing-does-not-zoom @e2e
  Scenario: Typing on a phone leaves the page where it is
    Given a member on a phone, in portrait or in landscape
    When they put the cursor in any field to type
    Then the phone's browser has no reason to zoom the page in

  @phone/tab-bar @web
  Scenario: A phone keeps the content in a tab bar and everything else in Settings
    Given a member on a phone
    When they open the app
    Then a tab bar at the bottom holds Home, Films & Series, Music and Books, and shows where they are
    And their avatar opens Settings, which leads to their own pages, each part of the settings and, for an administrator, every Admin page
    And a page opened from there has a way back

  @phone/tablet-sidebar @web
  Scenario: A tablet held upright opens the whole sidebar over the page
    Given a member on a tablet held upright, whose page takes the whole width
    When they press the sidebar button at the start of the top bar
    Then the sidebar slides over the page with every place it holds on a wider screen
    And choosing a place, or pressing beside the sidebar, closes it
    And turning the tablet sideways keeps the sidebar open beside the page

  @phone/page-scrolls-inside @web
  Scenario: Only the page scrolls, between bars that stay still
    Given a member on a page longer than the screen
    When they scroll it, or pull it past either end
    Then only the content between the top bar and the tab bar moves, and never sideways
    And opening another place starts at its top, and going back returns to where they were

  @phone/swipe-is-no-tap @web
  Scenario: A finger that slides over the page opens nothing
    Given a member on a page of posters and links
    When they slide a finger over one of them, in any direction
    Then it does not open
    And a tap opens it

  @phone/status-bar-follows-page @e2e
  Scenario: The status bar has the page's colour
    Given a member with Airtrove on their home screen
    When they open it, light or dark, whatever the device itself uses
    Then the strip behind the clock and the battery has the colour of the page

  @phone/safe-areas @web
  Scenario: Nothing a member needs hides behind the parts of the screen the phone keeps
    Given a phone whose status bar, camera or home indicator covers the edges of the app
    When the member uses the app
    Then the top bar's controls stay below the status bar, and the tabs above the home indicator
    And the music player and the end of a page stay above the tab bar
