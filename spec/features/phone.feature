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

  @phone/safe-areas @web
  Scenario: Nothing a member needs hides behind the parts of the screen the phone keeps
    Given a phone whose status bar, camera or home indicator covers the edges of the app
    When the member uses the app
    Then the top bar's controls stay below the status bar, and the tabs above the home indicator
    And the music player and the end of a page stay above the tab bar
