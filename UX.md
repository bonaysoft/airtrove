# UX

Airtrove's own interaction rules. Every page follows them. The visual system is in [DESIGN.md](DESIGN.md), and the product in [PRODUCT.md](PRODUCT.md).

## Structure

- The sidebar holds content first, then **Mine**, then **Admin**, which only administrators see. The [navigation scenarios](spec/features/navigation.feature) define the menu order. Settings opens from the user at the bottom of the sidebar.
- On a tablet held upright, the sidebar is closed until the member opens it from the button at the start of the top bar, and it is the same sidebar as on a wider screen.
- On a phone, a tab bar at the bottom holds the content items and nothing else. The avatar in the top bar opens Settings, a menu of the member's own pages, each part of the settings and the Admin pages; a page opened from it has a back button. A new place goes into that menu, not into the tab bar.
- The web player follows the device's own rotation; the page never turns or locks it.
- Each content kind has the same three tabs in the top bar: **Library** (what is in the drive), **Discover** (the catalogue), **Saved** (want to watch / watched, liked, and what the member follows). Admin pages with more than one view use tabs in the top bar the same way.
- Search is the ⌘K palette, reachable from every page. The bell in the top bar opens the member's inbox, where every notification that concerns them arrives; how a download is going is read on My requests, not in the top bar.
- A search for releases runs in its own dialog, shows its progress and results there, and ends when the dialog closes.
- Pages have no headline or description block under the top bar. The title lives in the top bar; content starts immediately.
- A settings page is rows grouped under short section headings. Each row names the setting and explains it on the left, and shows its current value and action on the right; editing opens inline beneath the row. A value that is not set reads as muted text, so nothing that is not a control looks like one.

## Titles and playing

- A work page (film, series, album, song, book) has one primary action, and it carries the state on its own: Play, Play in <external player>, Resume · N left, Play now · N% (while downloading), Waiting for approval, Waiting for release, Request. There is no separate status line. The state is the library's, so every member sees the same one.
- The caret beside Play switches the default player (browser, IINA, VLC, Infuse). The checked one is what Play does, and the choice is remembered per user. A version the browser cannot play disables the browser entry and falls back to the first external player.
- Request (请求入库) asks the library to hold the work and marks it wanted, or liked for music, on the requester's own list. A film is requested directly; a series opens a season picker, with Follow on by default for airing series; a book asks for its format. The rules are in [requests.feature](spec/features/requests.feature) and [follows.feature](spec/features/follows.feature).
- Follow (关注 for an artist or author, 追更 for a series) is the only action of an artist or author page, and sits beside Request on a series. On an artist, author or series it opens a choice between being told of new works, the default, and requesting them, with how far back and, for an author, which formats.
- Several files of one title are versions; identical copies in different storages are one version with several locations, chosen by the system.
- The web player's keyboard shortcuts work anywhere in the window while it is open, not only when the video has focus.

## Cards and lists

- Every work's card (poster, book cover, album cover) carries the same save mark top-right, opening the same choices for its kind; see DESIGN.md. A poster carries exactly two marks: the rating badge flush in the bottom-right corner and the save mark (want / watched / remove) top-right, which shows on hover until set. Nothing else goes on a poster. Portrait posters never show progress; progress lives on landscape cards and title pages.
- Lists that can be long offer filters in a bar above them and keep filters, tabs and the selected item in the URL.

## Actions and feedback

- Destructive actions confirm in a dialog that names what will be lost.
- Errors appear where the user acted: a field error under its field, a failed action next to its control.
- Limits of the Community edition are never advertised on pages. Buttons look normal; an action that would exceed a limit explains in a dialog that it needs Pro.
- Members never see upgrade prompts, machinery (torrents, indexers, nodes) or admin vocabulary unless it changes what they can play.
- Copy is short, plain and addressed to the reader. Every string exists in zh-CN and en-US.
