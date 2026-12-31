---
title: The Help app
description: What the Help app shows, how a guide is found and opened, and which entries of the desktop lead to it.
guide: architecture
version: 0.4.0
last_updated: 2026-12-26
maturity: preview
---

# The Help app

## Requirements

1. Help is an app of its own, `org.appmage.Help`, not a page of Settings.
2. It has a list of guides at the left, a search, the guide at the right, and Back and Forward.
3. It holds the guides of the installed apps and leads to the keyboard shortcuts.
4. It works without the internet. The online documentation is one button, and its address is the
   portal's (`OSSupernet.getPortalUrl()`).
5. It is in the launcher and is found with "help" and with questions such as "how do I …".
6. Every app's menu has **Help**, which opens the app's own guide.
7. The old Settings page `help` only opens the app. Links, the Assistant's `settings.panel.open` and
   saved tasks that name it go on working.
8. The text of a guide is shown through the shared safe rendering.

## How it works

**Guides.** `GuideLibrary` reads the Markdown files with `guide: user` in the `docs/` folders of the apps
in the agent catalogue, once, and again when the catalogue changes (an update or a sync). `HelpRpc` gives the
list (`listGuides`), a search (`searchGuides`), one guide (`getGuide`) and the online address
(`getOnlineDocsUrl`). All of them only read.

**Apps from the store or made here** are in the list by their name. Choosing one opens its `docs/usage.md`, or else
`docs/index.md`, from the app's verified image. What its maker wrote counts as somebody else's text for the
Assistant (`builtIn: false`, `JUDGED_READS`).

**Search.** Words that say nothing about the subject ("how", "do", "my") are left out. A guide is found when
it has every other word, or when its title or app is named by one of them; those with only some of the
words come lower. The part that has most of the words is opened.

**Launcher.** `HelpSearchProvider` lists the guides that answer a question. For words that are no question
it lists a guide only when its title or app has all of them, below the app and the setting itself. A question
no guide answers still offers Help.

**Addresses.** `DesktopAppRegistryRpc.launchApp({ id: "org.appmage.Help", tab })` opens one guide; `tab` is an
app id, or `<app id>/<guide>` with an optional `#part`. A launch of Settings with `tab: "help"` becomes a launch
of Help in `DesktopAppRegistryService.launchApp`.

**Menus.** `OsAppShellBase.setMenuModel` adds the entry, so no app writes its own. Dialog windows and
windows without a menu (Open With, the installer) have none.

## Additions beyond the request

- A search result opens at the part of the guide that fits, and Back returns to the place that was read.
- Help opens with its own short guide, not with the one for Settings as the old page did.
- A guide's `index` is not listed when the app has a `usage` guide, because it is a short page of links.

## Not part of it

- The general user guides (`project/docs/user/`: getting started, desktop, troubleshooting) are not installed as
  files, so Help can't show them. The online documentation has them.
- The guides are in English only.
- The search and the launcher don't look into the guides of apps from the store or made here. Each app's files are
  in an image of their own, and a search would have to open all of them.
