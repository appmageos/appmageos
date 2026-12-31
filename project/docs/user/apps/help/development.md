---
title: Help development
description: Ownership, the guide library, addresses of guides and tests of the Help app.
guide: developer
version: 0.4.0
last_updated: 2026-12-26
maturity: preview
---

<!-- Generated from subsystems/web-runtime/apps/help/docs/development.md by just agent-catalogue. Edit that source, not this publication input. -->


Specification: `project/docs/architecture/specs/help-app.md`

# Help development

| Part | Where |
| --- | --- |
| Window, commands and state | `src/client/components/OsHelpApp.js` |
| List of apps, and what a search found | `src/client/components/GuideList.js` |
| The guide shown, its links and parts | `src/client/components/GuidePage.js` |
| Names of guides, links, the online button | `src/client/helpGuide.js` |
| Which guides there are, and the search | `system-ui-server/src/server/help/GuideLibrary.js` |
| Methods | `system-ui-server/src/server/rpc/HelpRpc.js` |
| Launcher results | `system-ui-server/src/server/search/providers/HelpSearchProvider.js` |
| The Help entry in every app's menu | `OsAppShellBase.withHelp` and `openHelp` |

A guide is named `<app id>/<name>`, with `#part` for a heading. The app id alone
is the app's first guide: `usage`, else `index`; for Settings the overview of its
pages. The window takes that name as the `tab` of its launch.

**An app's guide appears by itself** when its `docs/` has a Markdown file with
`guide: user` in the front matter. Guides for developers are not listed, and
neither is the `index` of an app that has a `usage` guide; links open both.
Titles and texts come from the files, which are English; the names of the apps
and everything around the guides is translated.

A guide's text goes through `renderUntrusted`. Pictures are left out, because
their addresses are on the website.

An app that wants the menu entry in another place adds its own with
`opensHelp: true` and `action: () => this.openHelp()`; the shell then adds none.

Tests: `just test-app org.appmage.Help`, `system-ui-server/tests/help-rpc.test.js`
and `help-search.test.js`, and the live script `tests/live/guides.live.mjs`
(`just test-apps-live`).

[Overview](../help.md) · [Using Help](usage.md)
