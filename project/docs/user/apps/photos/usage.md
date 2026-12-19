---
title: Photos usage and safety
description: Image workspaces, document identity, saving and honest verification limits.
guide: user
version: 0.2.0
last_updated: 2026-12-12
maturity: preview
---

<!-- Generated from subsystems/web-runtime/apps/photos/docs/usage.md by just agent-catalogue. Edit that source, not this publication input. -->


# Usage and safety

Open a supported image and confirm its active tab and dimensions before editing.
View, Edit and Paint are internal workspaces. Zoom/pan are viewing state;
adjustments, rotations/flips, crop and paint affect exported image data. Crop is
available only with a valid untransformed selection. Undo history is bounded by
entry count and memory; an evicted operation cannot be recovered through Undo.

Save writes the active document; Export Copy writes a separate image. With an
explicit path, the owning verified write RPC checks the persisted bytes' digest.
Without a path the existing native picker may require human interaction.
Cancellation/failure must not report a durable save or clear the dirty state.
A failed Save As also keeps the document's previous name and location, so a
later Save never writes to a path that was never saved.
An echoed command result is not a persisted-image proof.

## Brush colours

`photos.brush.set` and the colour picker accept a six-digit hex colour
(`#rrggbb`). A three-digit `#rgb` is expanded, and both are stored in lower case.
Any other value, such as a colour name, a CSS function or markup, is refused with
`INVALID_COMMAND_INPUT`, and the brush (colour and width) stays unchanged.
File names are shown as text.

Do not infer full paint/text/stroke coverage from workspace selection or an
existing transform test. Installation tests use temporary images and do not
modify the user's photo documents. External file fixtures are copied before use.

[Overview](../photos.md) · [Development](development.md)
