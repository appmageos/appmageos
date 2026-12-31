---
title: Photos development and tests
description: Component-owned capabilities, image computation, rendering lifecycle and owned-fixture tests.
guide: developer
version: 0.2.0
last_updated: 2026-12-25
maturity: preview
---

<!-- Generated from subsystems/web-runtime/apps/photos/docs/development.md by just agent-catalogue. Edit that source, not this publication input. -->


Specification: `project/docs/architecture/design/subsystems/web-runtime/apps/photos-and-paint-architecture.md`

# Development and tests

Photos owns its manifest/layout/root, operation model, actual pixel/history
helpers, Markdown and tests. Its command and state fields use the
common component SDK. Shared registration/readiness/disposal replace the old
Feature/Registry/proxy paths. File/window/configuration services remain shared.

Human controls use the same executor; rendering, tab state, canvas coordinate
math, image decoding, paint history and requestAnimationFrame scheduling retain
their implementations. No metadata generation runs application code. State
reads are bounded, not frame-by-frame canvas serialization. Decode generations
and resize observers are released on close.

`flushActiveEditorToTab` keeps a hidden tab's picture, paint, settings and history in
`sessions`; `_mountEditor` puts them back and otherwise starts empty before it decodes.
`PhotoFormats.js` tells kinds by their bytes and is the only place that encodes; it
checks the type that came back. Adjustments go into a file through `adjustPixels`, not
the canvas `filter`, which some engines ignore. All writes use the SDK's
`writeWholeFile`. `tests/keeps-work.test.js` and `tests/export-formats.test.js` run the
real component with real picture files.

Every command that loses or replaces work takes the picture's `document` and checks it right
before it acts (`inFront`, `requireDocument`); a person's question goes through
`askAboutDocument`. `documentMark` counts the edits. `tests/one-document.test.js`.

The folder view is `PhotosFolderModel.js` (which pictures, which are selected; no page),
`PhotosFolderView.js` (tiles, keys, Trash) and the shared `PictureThumbnails`; it never reads
the pictures' own files. `PhotosSlideshow.js` reads one saved file at a time and touches no tab.
While one of them is in front, the picture's own keys do nothing.

`tests/live/everyday.live.mjs` does the everyday jobs as a person and as the Assistant on a
test system (`just test-apps-live --instance <n> --app org.appmage.Photos`).

Run `just test-app org.appmage.Photos` and `just agent-catalogue --check`.
Under an exclusive test reservation, `just test-photos-live <instance> <uid>`
uses its own nonsquare PNG, exact native/controller target, human bindings,
independent saved-byte readback and cleanup. It refuses an existing Photos
window/controller. An optional input image is copied into owned scratch first.
These tests do not qualify all drawing tools, native pickers or release images;
keep any unsupported verification explicit.

[Overview](../photos.md) · [Usage](usage.md)
