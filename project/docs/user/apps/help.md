---
title: Help
description: The guides that came with AppMageOS and its apps, with search, readable without the internet.
guide: user
version: 0.4.0
last_updated: 2026-12-26
maturity: preview
---

<!-- Generated from subsystems/web-runtime/apps/help/docs/index.md by just agent-catalogue. Edit that source, not this publication input. -->


# Help

Help shows the guides for people that are installed with AppMageOS and its apps:
a list at the left, a search over all of them, and the guide at the right.
Nothing is fetched from the internet.

- [Using Help](help/usage.md): find a guide, search, keyboard shortcuts, the online documentation.
- [Development and tests](help/development.md): where the parts are and what is tested.

Agents: to answer a question from a guide, search with `HelpRpc.searchGuides`
and read with `HelpRpc.getGuide`; no window is needed. To put a guide on the
person's screen, use the app command `help.guide.open`.
