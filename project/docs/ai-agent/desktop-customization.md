---
title: Making Themes, Widgets and Panel Applets
description: How agents make desktop themes, widgets and panel applets as projects, check, review and deploy them, then place and remove them.
guide: developer
version: 0.2.0
last_updated: 2026-12-06
maturity: preview
topic_id: agent.customize
token_budget: 900
---

# Making themes, widgets and panel applets

Each one is a project. You write its files in the project's `creation/`
folder; the OS checks them, an AI review compares them with the request and
the look and feel, and the person approves the deploy. Nothing is written
straight into the installed places. Commands: `caps CreationRpc` (or `create
new|check|review|deploy|rollback`).

## Steps for all three

1. `CreationRpc.start {kind, id, name, request}`. `kind` is `theme`,
   `widget` or `applet`. `request` is what the person asked for, in their
   words: the review checks against it. Data you look up (below) goes in
   `details`; the review refuses one left blank. It returns the `project`
   and the `folder`, with starting files.
2. Edit the files (below).
3. `CreationRpc.check {project}`. It takes a few seconds and writes nothing.
   Fix every error it lists and check again.
4. `CreationRpc.deploy {project}`. It checks again, runs the AI review, and
   asks the person. A blocking review finding comes back as `findings`:
   fix them and deploy again. Report it done only when the result says
   `deployed: true`.
5. Deploying again updates it everywhere it is shown. `CreationRpc.rollback
   {project}` goes back to the previous version.

## A theme

`theme.json` starts as a copy of the current theme. Give it the new `id`
and `name` (the same as in `creation.json`). Remove `flagship`, `default`
and `looksLike` unless asked. Keep `osPreset` and `ux`. Change the tokens:
both `tokens.light` and `tokens.dark` are needed. Primary text needs 4.5:1
and secondary 3:1 against `--os-surface-0`. A person who asks for a theme
wants to see it: the deploy switches to it and answers `applied`; say it
is on only then. Pass `apply: false` only when they said to keep the
current theme.

## A desktop widget or a panel applet

`extension.json`: `id`, `name`, `kind` (`"widget"` or `"applet"`), `entry`
(default `index.html`), `icon` (a Bootstrap Icons name) and `size` `{w, h}`
(an applet is at most 240×64). The HTML runs sandboxed with no network, no
storage and no access to the desktop, so inline the script, styles and
images. For live data, declare it: `"channels": ["weather"]`, then
`appmage.on("weather", (w) => ...)` receives `location`, `temperature`,
`high`, `low`, `condition`, `humidity`, `wind` (°C, km/h), at load and when
it changes. Nothing else is sent; there is no other event to listen for. Style it only with theme tokens: `var(--os-text-primary)`,
`var(--os-accent-default)`, `var(--os-font-size-*)`, `var(--os-radius-*)`,
`var(--os-motion-duration-*)`. The check refuses literal colours, px font
sizes, font families, radii, shadows and durations, and renders it headless
in light and dark: a script error or a blank result fails.

Other data (a calendar date, a name) is looked up now, passed as `details`
and written into the script: "my holiday" is `calendar search holiday`. Say
"pre-filled" only when the script holds it.

A person who asks for a widget or an applet wants to see it. After the
deploy, place it, then say where it is; don't ask whether to add it:

- **A widget:** `UserExtensionRpc.place {id}` puts it on the workspace shown
  now, clear of the icons, and reads it back; `placed: false` takes it off. `desktop.widgets.state` shows `extension.shown`
  true once it has drawn.
- **An applet:** `UserExtensionRpc.place {id, section}`.
  `desktop.panel.state` shows `extensionShown: true` for `ext:<id>`.

`UserExtensionRpc.remove` uninstalls one; it asks the person first.

## Common mistakes

- Editing the files and saying it changed. Nothing shows until a deploy.
- Using a shipped theme's id. Give the theme its own id.
- Loading anything from a URL. It is blocked, so it shows nothing.
- Saying it is "on the desktop" after the deploy. Deploying does not place it.
- Asking "Do you want me to switch to it / add it?" after making one.

A person's own guides: `docs show guide:user/desktop/personalization/themes`
and `docs show guide:user/desktop/personalization/widgets`.
