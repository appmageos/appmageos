---
title: Image Viewer And Editor
description: Default image viewing and lightweight editing app.
status: active
date: 2026-06-17
guide: architecture
version: 0.1.0
last_updated: 2026-06-17
maturity: concept
---

# Image Viewer And Editor

## Purpose

Provide a default image viewer first, then lightweight crop/rotate/annotate editing.

## Framework Starting Point

- Component: `ImageViewerApp`
- RPC: `FileManagerRpc`
- Optional service: `MediaService`

## MVP

- Open common image formats in a window.
- Zoom, fit, actual size.
- Next/previous in folder.

## Later

- Crop.
- Rotate.
- Annotate.
- Resize/export.
- Metadata.
