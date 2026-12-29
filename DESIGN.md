---
name: Airtrove
description: A private media library in the cloud — artwork-led, dark by default with a neutral light appearance, and one projector-white light for the action that plays or gets a title.
colors:
  ground: "#0c0b0a"
  ground-raise: "#171514"
  ink: "#f3efe9"
  ink-2: "#b9b2a8"
  ink-3: "#8b847b"
  brand: "#f2ede4"
  brand-ink: "#14110d"
  brand-gem: "#e8c27a"
  ready: "#8fd19e"
  in-flight: "#d9b46a"
  line: "rgba(243,239,233,0.10)"
  glass: "rgba(243,239,233,0.08)"
  glass-hover: "rgba(243,239,233,0.14)"
  danger: "#f08a7e"
  shade: "#000000"
  kind-movie: "#e8c27a"
  kind-series: "#9fb8d8"
  kind-music: "#c49ad0"
  kind-book: "#9ad0c4"
  kind-other: "#6d665e"
typography:
  title:
    fontFamily: "Hanken Grotesk, PingFang SC, Noto Sans SC, system-ui, sans-serif"
    fontSize: "20px"
    fontWeight: 700
    lineHeight: 1.3
    letterSpacing: "-0.01em"
  body-lead:
    fontFamily: "Hanken Grotesk, PingFang SC, Noto Sans SC, system-ui, sans-serif"
    fontSize: "17px"
    fontWeight: 400
    lineHeight: 1.65
  body:
    fontFamily: "Hanken Grotesk, PingFang SC, Noto Sans SC, system-ui, sans-serif"
    fontSize: "15px"
    fontWeight: 500
    lineHeight: 1.5
  label:
    fontFamily: "Hanken Grotesk, PingFang SC, Noto Sans SC, system-ui, sans-serif"
    fontSize: "13px"
    fontWeight: 600
    lineHeight: 1.4
  action:
    fontFamily: "Hanken Grotesk, PingFang SC, Noto Sans SC, system-ui, sans-serif"
    fontSize: "17px"
    fontWeight: 700
    lineHeight: 1
rounded:
  sm: "6px"
  md: "8px"
  lg: "10px"
  xl: "12px"
  full: "9999px"
spacing:
  xs: "4px"
  sm: "8px"
  md: "16px"
  lg: "24px"
  xl: "32px"
  stage: "56px"
components:
  button-play:
    backgroundColor: "{colors.brand}"
    textColor: "{colors.brand-ink}"
    typography: "{typography.action}"
    rounded: "{rounded.xl}"
    height: "52px"
    padding: "0 30px 0 24px"
  button-quiet:
    backgroundColor: "{colors.glass-hover}"
    textColor: "{colors.ink}"
    typography: "{typography.action}"
    rounded: "{rounded.xl}"
    height: "52px"
  button-icon:
    backgroundColor: "{colors.glass}"
    textColor: "{colors.ink}"
    rounded: "{rounded.xl}"
    size: "52px"
  chip-version:
    backgroundColor: "{colors.glass}"
    textColor: "{colors.ink-2}"
    typography: "{typography.label}"
    rounded: "{rounded.md}"
    height: "32px"
    padding: "0 12px"
  poster:
    backgroundColor: "{colors.ground-raise}"
    rounded: "{rounded.lg}"
  poster-tag:
    textColor: "{colors.ink}"
    typography: "{typography.label}"
    rounded: "{rounded.sm}"
    height: "24px"
    padding: "0 9px"
  nav-item:
    textColor: "{colors.ink-2}"
    typography: "{typography.body}"
    rounded: "{rounded.lg}"
    padding: "9px 10px"
  nav-item-active:
    backgroundColor: "{colors.glass-hover}"
    textColor: "{colors.ink}"
  search:
    textColor: "{colors.ink-3}"
    rounded: "{rounded.full}"
    height: "38px"
---

# Design System: Airtrove

> Status: **adopted** (2026-12-01). The brand colour and the ground are **provisional**: they live in two tokens (`brand`, `ground`) so they can change later without touching components.

## Overview

**Creative North Star: "Artwork in a Dark Room"**

Airtrove is a media library people mostly use in the evening, so the interface is by default a dark room in which the artwork is the only light. A light appearance serves daytime use with the same character (see [Colors](#colors)). The visual benchmark for browsing is Infuse: artwork-led pages, one obvious action, and a library that appears without being managed. Airtrove is not a player client (PRODUCT.md), so its pages add what a player does not have: every title carries a library state (in your library, arriving, requested, waiting), and that state decides the action, which may be the web player, an external player, or Get it.

Artwork carries the colour. Backdrops fill the stage, titles are TMDB logo art rather than set type, posters and portraits are the texture of every page. The chrome is warm near-black, warm off-white ink, and translucent "glass" controls that sit on the artwork without competing with it. The single light in the room is projector white: the play action. Colour inside the interface means state, never decoration.

**Key Characteristics:**
- Dark by default for evenings, living room, lights low; light on request or when the device asks for it.
- The film's artwork is the only large colour field on any page.
- One projector-white action per view, and it follows the title's state.
- State has a fixed colour vocabulary: green for in your library, warm amber for in flight.
- Bilingual by default: every layout is checked in zh-CN and en-US.

## Colors

Warm near-black and warm off-white, with two state colours and no decorative accent.

### Two appearances, one set of tokens
Every colour is a semantic token with a dark and a light value, and components use only the tokens (`bg-ground`, `text-ink-2`, `bg-ink/12`, …), never a literal colour; `src/styles/tokens.test.ts` fails on one. The front matter lists the dark values; the light ones are below. The appearance is chosen in Settings › Account (System, Light, Dark; System by default, and dark when the device states no preference), remembered in the browser, and applied before the first frame by `index.html`.

| Token | Dark | Light |
| --- | --- | --- |
| `ground` | `#0c0b0a` | `#ffffff` |
| `rail` (the desktop sidebar) | `#0c0b0a` | `#f5f5f7` |
| `ground-raise` | `#171514` | `#f5f5f7` |
| `ink` | `#f3efe9` | `#1d1d1f` |
| `ink-2` | `#b9b2a8` | `#4a4a4f` |
| `ink-3` | `#8b847b` | `#69696e` |
| `brand` | `#f2ede4` | `#1d1d1f` |
| `brand-ink` | `#14110d` | `#ffffff` |
| `brand-gem` | `#e8c27a` | `#a8731a` |
| `ready` | `#8fd19e` | `#2a7346` |
| `in-flight` | `#d9b46a` | `#8a5a0e` |
| `pro` / `pro-ink` | `#e8c27a` / `#14110d` | `#9c6b16` / `#ffffff` |
| `danger` | `#f08a7e` | `#b42318` |
| `line` | ink at 10% | black at 10% |
| `glass` / `glass-hover` | ink at 8% / 14% | black at 5% / 8% |
| `shade` | `#000000` | `#1d1d1f` |
| `shadow` (box-shadow colour) | `#000000` | black at 35% |
| `overlay` (menus, dialogs, the search palette) | `#171514` | `#ffffff` |
| `kind-movie` / `kind-series` / `kind-music` / `kind-book` / `kind-other` | `#e8c27a` / `#9fb8d8` / `#c49ad0` / `#9ad0c4` / `#6d665e` | `#a8731a` / `#4a6d99` / `#8a5aa0` / `#2f7a6e` / `#8c8379` |
| `avatar-1` … `avatar-8` / `avatar-ink` | `#e8c27a` `#9fb8d8` `#c49ad0` `#8fd19e` `#d9a07a` `#e89a9a` `#9ad0c4` `#b8b0e0` / `#14110d` | `#d6a64a` `#86a5cc` `#b98bc8` `#74b886` `#cf8f5f` `#d98585` `#78b8aa` `#a198d4` / `#1d1d1f` |

The light appearance follows Apple TV's: a neutral white ground with no warm cast, a light grey rail and raised surfaces (`#f5f5f7`), near-black ink, greys that are neutral rather than warm, and the artwork still the only large colour field. Its primary action swaps projector white for near-black with white text. Only the light appearance is neutral; the dark one keeps its warm values. Every text token meets WCAG AA (4.5:1) on `ground` and `ground-raise` in both appearances; in the light one `ink-3` also does on `glass-hover`, and in the dark one on `glass` over `ground`.

### Primary
- **Projector White** (`brand`): the play action and its siblings (Play, Resume, Play now, Get it), focus rings, text selection and progress fills. Its text is `brand-ink`. Near-black in the light appearance.

### Neutral
- **Showtime Black** (`ground`): every page background. Warm, not pure black.
- **Raised Black** (`ground-raise`): image placeholders and the rare raised surface.
- **Ink / Ink 2 / Ink 3** (`ink`, `ink-2`, `ink-3`): primary text; secondary text and inactive navigation; tertiary metadata, placeholders and group labels.
- **Glass / Glass Hover** (`glass`, `glass-hover`): translucent fills for secondary buttons, chips, the active navigation item and hover states. They sit on artwork, so they stay translucent.
- **Line** (`line`): dividers and the rail's edge.
- **Shade** (`shade`): shadows and the scrims laid over artwork.

### Semantic
- **Ready** (`ready`): "in your library". A dot or small mark, never a fill.
- **In Flight** (`in-flight`): downloading, waiting for a release.
- **Danger** (`danger`): errors and destructive actions in operate surfaces, and the bell's count of unread messages.
- **Capacity kinds** (`kind-movie`, `kind-series`, `kind-music`, `kind-book`, `kind-other`): what fills a storage, in the admin capacity bar and its legend, and nowhere else. Each keeps at least 3:1 against `ground-raise` in its appearance.
- **Genre hues** (`genre-*`): one per music genre, filling that genre's tile in Music › Discover under a large tilted motif from the icon set, and nowhere else. A tile keeps dark ink in both appearances, so each hue is dark enough for it, and neighbouring genres sit far apart on the wheel.

### Named Rules
**The One Light Rule.** Projector white fills one control per view: the action that plays (or gets) the film. Everything else is glass.

**The Artwork Owns Colour Rule.** No coloured panels, gradients or illustrations in the chrome. If a page needs colour, it shows artwork; a music genre has no artwork, so its tile takes its genre hue.

**The State Colour Rule.** Green and amber mean state and nothing else. Errors use `danger`, only in operate surfaces.

**The Artwork Stays Dark Rule.** Whatever sits on artwork keeps the dark values in the light appearance: the title stage, the backdrop hero of a series, poster and card art with their marks, the player and the watch page, and the sign-in page. Such a region carries `data-theme="dark"`, so its scrim and its light text come from the same tokens. Menus and panels that open from it follow the page.

## Typography

**Body Font:** Hanken Grotesk, falling back to PingFang SC / Noto Sans SC for Chinese.
**Display:** none. Titles are TMDB logo art. When a title has no logo, set it in the body font at 700, 56–72px, and keep it on one or two lines.

**Character:** a quiet, slightly warm grotesk that stays out of the poster's way.

### Hierarchy
- **Title** (700, 20px, -0.01em): section headings ("Cast", "More from Wim Wenders").
- **Body Lead** (400, 17px, 1.65): the synopsis. 60ch measure, clamped to three lines on desktop and two on phones, with "More".
- **Body** (500, 15px): navigation, metadata lines, status lines.
- **Label** (600, 13px): chips, poster tags, counts, group labels.
- **Action** (700, 17px): the play-row buttons.

### Named Rules
**The Tabular Rule.** Runtimes, years, ratings, sizes, progress and counts use tabular numerals.

## Layout

A fixed 232px rail on the left (solid `rail` beside the content: `ground` in the dark appearance, a light grey in the light one; items per the [navigation rail](#navigation-rail)), a top bar (back, search, the bell) on plain `ground`, or floating with no background over a stage, and the content column.

- **Stage:** a title page opens with a full-bleed backdrop at least 88vh tall. A left-and-bottom scrim keeps the info column legible. The info column (max 600px) sits bottom-left: logo art, metadata, status line, play row, version chips, synopsis, credits.
- **Rails:** horizontal rows of posters (168px wide) and people (132px), snapping, below the stage. Section padding 56px on desktop, 16px on phones.
- **Tablets (704 to 1023px, such as an iPad held upright):** the content takes the whole width. A sidebar button starts every top bar and slides the whole rail over the page, 280px wide.
- **Phones (below 704px):** the rail becomes a bottom tab bar of the four content items, 56px tall above the home indicator. The member's avatar joins the bell in the top bar and opens Settings, whose first page lists everything else the rail holds.
- **Scrolling:** the shell fills the screen and never moves. Only the page between the top bar and the tab bar scrolls and springs back. A page hands its top bar to the shell with `TopBar`; the floating controls over artwork stay in the page and scroll with it.
- **Safe areas:** an installed app's status bar is a strip in the page's `ground`, and the page starts below it. Controls keep clear of the camera and the home indicator through the `--safe-*` and `--tab-bar` variables in `globals.css`. Anything fixed to the bottom sits above `--tab-bar`.
- **Narrow title pages (≤860px):** the stage scrim becomes bottom-heavy. The synopsis clamps to two lines, credits hide, version chips scroll horizontally, and the play button takes the remaining width of its row.

## Elevation & Depth

Depth comes from the artwork and the scrim, not from cards. Posters cast a soft, offset shadow (`0 12px 28px rgba(0,0,0,.45)`) and lift 4px on hover. The play button glows faintly in its own colour. Chrome that floats over artwork (a stage's back button, search and bell) uses a 12–24px backdrop blur over the artwork. That blur is functional, because it keeps controls legible over moving imagery. Nothing else blurs.

**The No-Card Rule.** Content is never boxed into cards on member surfaces. Sections are a heading and a rail.

## Shapes

Soft, consistent corners. Controls and chips 8–12px, posters and portraits 10px, pills only for search and counts; the bell is a 38px circle. Posters are always 2:3; portraits 3:4.

## Components

### Play row
- **Primary:** projector white, 52px tall, 12px radius, icon plus verb. The verb follows state: 播放 / Play (web player), 用 IINA 播放 / Play in IINA (format the browser cannot play; an "other players" menu sits beside it with Copy playable address), 继续播放 · 剩 N / Resume, 立即播放 + inline progress / Play now, 获取 / Get it. When the state cannot play yet (requested, waiting), the button turns quiet (glass) and says where it is.
- **Siblings:** 52px square glass icon buttons: My List, trailer, more. On phones the trailer folds into more.
- **No status line.** The primary action carries the state on its own (Play, Play in IINA, Resume · N left, Play now · 62% with a progress bar, Waiting for approval, Waiting for release, Get it); details live in its tooltip and in the play menu.
- **Version chips** below the row, only when the film is playable: source · quality · size, audio, subtitles.

### Players
- **Full-screen player:** Airtrove's own controls over the video, in the dark values of the Artwork Stays Dark Rule.
- **Download preview:** the packaged Video.js skin, coloured with the brand tokens, not the browser's native controls, which differ in every browser.

### Poster
2:3 artwork, 10px radius, soft shadow; below it the title and the year. The art carries two marks and nothing else:

- **The rating**, flush in the bottom-right corner: a semi-transparent badge (only its top-left corner rounded), ★ plus the TMDB score.
- **The save mark**, top-right: a bare icon (no background, border or shadow) that opens Want to watch / Watched / Remove. Unsaved, it appears on hover only; saved, it stays visible (filled bookmark for want, filled check for watched).

No other buttons on a poster: playing and getting happen on the title page.

### The save mark on every work's card
A film's or series' poster, a book's cover and an album's cover carry the same save mark (`CardSaveMark`), in the same place and with the same icons: an empty bookmark unsaved, a filled bookmark for want (or saved, for music), a filled check for done. It keeps the Artwork Stays Dark Rule, so it reads as a light icon on any artwork in either appearance. A film or series opens Want to watch / Watched / Remove, a book Want to read / Read / Remove, and an album is saved or not with one click, since music has only Saved. A work's page uses the same icons for the same mark. Songs keep the heart for liked songs, which is a different list.

### Brand mark
A chest whose lid is lifted by a gap of air, with a gem at the opening: a trove kept in the air. The chest is `ink` and the gem is `brand-gem`, gold (`#e8c27a` on dark, `#a8731a` on light). Inside the interface the mark stands on its own, with no tile, as in `airtrove-mark-on-dark.svg` / `airtrove-mark-on-light.svg`; outside it (favicon, home-screen icon, README, store art) it sits on a `ground` tile, as in `airtrove-icon.svg`. The gem is the one colour in the chrome that is not a state: it is the product's identity, so the rule that colour in the chrome means state does not apply to the mark. The sources, the icon and the wordmark (Hanken Grotesk 640, outlined) are in [docs/brand/](docs/brand/); the wordmark carries the name the product is moving to ([#155](https://github.com/bonaysoft/airtrove/issues/155)).

### Navigation rail
Content first, with no group label: 首页 Home, 影视 Films & Series, 音乐 Music, 书 Books (each page has Library · Discover · Saved tabs). Then **我的 / Mine** (日历 Calendar, 我的请求 My requests), then the admin-only **管理 / Admin** group (总览, 请求审批 with a count, 存储, 下载节点, 索引器, 元数据源, 用户). The active item gets a glass fill. The user, with settings, sits at the bottom.

### Top bar
Back, a pill search with ⌘K, and the **bell**: a glass circle carrying the number of unread messages on a `danger` badge (9+ past nine). It opens the inbox panel: the messages newest first, an unread one marked with a `danger` dot, each opening the page it is about, and 全部已读 / Mark all read.

### Transfers
A release reaches the library in two steps, a download onto the node and then an upload into the storage. The Downloads page, a node's card and the task list show each one as a `TransferRow`, about 53px tall: a small poster, the title over one line of facts, the bar, the speed and icon buttons. Both steps share one bar, the upload in `ready` drawn over the download in `in-flight`, and their speeds take the same colours. A drive that can take a file it already holds has the node read the whole file first; that check fills the bar in pale `ready` and is named 上传前校验, so a finished download never sits at 100% in silence. Transfers that ended or have not started keep the row and say why in place of the bar. All of them sit in one list, moving ones first. What a node gives other downloaders is 做种, never 上传.

### Admin surfaces
Admin pages are held to the same bar as member pages; they are operate surfaces, not settings dumps.

- **No page headline or description.** The page title lives in the top bar (with its tabs); the content starts directly with the first section. Don't add a status sentence or explanatory subtitle at the top of a page.
- **Show the real thing**: posters of the requests waiting, the titles a node is downloading, storage usage split by media kind, an indexer's last 24 hours of health checks, a live sample fetched from each metadata source, each member's recent requests.
- **Cards per object** (a storage, a node, an indexer, a member) with the object's own numbers; no repeated icon + title + "管理" rows.
- **A storage card holds everything about its drive.** It answers how full the drive is and with what, where it keeps the library and whether it needs attention. The account, the folder and the state each have their own place and are never joined in one line. The card is not clickable and has no page of its own: an icon beside the folder tells direct playback from relayed and opens the lines, Scan is its one button, the rest is in its ⋯ menu, and a scan's progress and full counts open in a dialog.
- **Configuration reads as a sentence** where it can, with a live preview of its effect (the fulfilment rule shows what it would pick for a real request).
- **Hand work gets a workspace**, not a modal: matching unidentified files is a two-pane list + candidates page.
- **No letter tiles as icons**; generic stroked glyphs only. Media-kind colours (film, series, music, book) are used only in capacity breakdowns.

### Copy and states
Every word on screen is production copy, and every flow shows all of its states.

- **Copy is final**: short, plain, addressed to the reader ("你把密码告诉对方"), never a note to the designer. Titles state the situation ("成员已达上限", "邀请邮件是 Pro 功能"), not a stitched phrase.
- **Each flow shows its states**: the form, validation errors next to the field that caused them, the result, and the limit or permission dialog.
- **Dialogs** have a title, a body that says what happens and what to do, and a cancel plus one primary action named for the action ("创建账号", "发送邀请").

## Do's and Don'ts

### Do:
- **Do** let the backdrop fill the stage and use the title's logo art.
- **Do** give every title a visible state, on its page and on its poster.
- **Do** keep projector white to the one action that plays or gets the film.
- **Do** check every surface in Chinese and English at desktop and phone widths.

### Don't:
- **Don't** add a decorative accent colour; the brand colour is a token decision, not a page decision.
- **Don't** box member-facing content into cards, or use stage-sized blur and glass as decoration.
- **Don't** put downloads, release search or storage vocabulary on member surfaces except where it changes what you can play.
- **Don't** use cinema metaphors in copy (影院, 放映); the product is a library.
- **Don't** use emoji or Unicode glyphs as icons; icons are one stroked SVG set (1.8px stroke).
