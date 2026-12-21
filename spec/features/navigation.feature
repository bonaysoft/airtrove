Feature: Navigation
  Airtrove's sidebar holds every place a member can open, and shows when a short window leaves some of them below.

  @navigation/sidebar-overflow-cue @web
  Scenario: A short window shows that the sidebar continues below
    Given a member on a window whose sidebar menu is longer than the space above the user panel
    When they look at the bottom edge of the menu
    Then a fade at the bottom edge shows that more items are below
    And scrolling to the end removes it, and it is absent when every item fits
