---
title: Files development
description: Component-owned operations, real filesystem models and bounded migration validation.
guide: developer
version: 0.2.0
last_updated: 2026-12-25
maturity: preview
---

<!-- Generated from subsystems/web-runtime/apps/files/docs/development.md by just agent-catalogue. Edit that source, not this publication input. -->


Specification: `project/docs/architecture/design/subsystems/web-runtime/apps/file-manager-app.md`

# Files development

[Files](../files.md) owns its launch layout, root and six private components:
breadcrumbs, sidebar, browser, preview, properties and status bar.
`OsFileManagerApp` declares ordinary `command()`/`state()` fields. Human bindings
and agents use the same shared execution/verification engine; there is no
app-local Feature factory or CommandRegistry.

`FilesModel` retains real path validation, navigation, file-operation readback,
tab/view state and background-task verification. `FilesSearchModel` retains the
owned search lifecycle. Both are passive before managed helper registration;
listing, directory watches and the optional terminal start during operational
initialization. Managed children load by explicit package-relative module URL.

The filesystem RPC/service, archive/transfer workers, generic resource picker,
desktop background-task overlay, embedded TerminalPanel and marked renderer are
shared dependencies, not private Files backend/vendors. Do not move those merely
because their names contain “file”. Shared services survive a Files window closing.

Run `just test-app org.appmage.Files` for package and relevant shared backend
regressions. Under an exclusive instance reservation, use `just test-files-live
<instance> <uid> <slice>` for owned native workflows. Host tests and relocation
acceptance do not qualify every cloud, permissions, native-dialog or hardware
path. The test-only inventory records outstanding coverage honestly.

Change this linked guide with behavior, regenerate `just agent-catalogue` and
require `just agent-catalogue --check`. Do not edit generated contract/publication
projections. See [usage](usage.md) and [search](search.md) for success semantics.

## Column widths

`src/client/filesColumns.js` `fitColumns()` is the only place the widths of the places
sidebar, file view and preview/properties pane are decided. The window never needs a
horizontal scrollbar:

- Defaults are shares of the window: sidebar 16% (160–260px), preview 30% (260–480px).
  The file view keeps at least 320px.
- When the window is too narrow, the preview pane shrinks, then hides for now (the user's
  choice to show it is kept, `data-auto-collapsed="true"`), and only then the sidebar shrinks.
- Widths the user drags win (`columnsSetByUser` in `appmage.files.config`), clamped to the
  window they are shown in. Older configs without that flag get the defaults.
- The places sidebar never scrolls sideways: long names ellipsize, with the full name as a tooltip.

`tests/files-columns-fit.test.js` checks the fit at widths from 480 to 3840px.

## The open and save window

It is the shared resource picker (`OsResourcePicker.js`, kind `file`) for every app, not a part
of Files. A choice in it gives an app access to that file, so it is for the person only
(`data-human-only`); the Assistant names paths in its own commands instead. **New Folder**,
the name search and the sort order work in the shown folder only.
