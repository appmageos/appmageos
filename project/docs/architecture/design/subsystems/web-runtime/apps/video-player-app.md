---
title: Video Player App
description: Default video playback app for local media.
status: active
date: 2026-06-17
guide: architecture
version: 0.1.0
last_updated: 2026-06-17
maturity: concept
---

# Video Player App

## Purpose

Provide a simple local video player using browser/WebKit media capabilities where possible.

## Framework Starting Point

- Component: `VideoPlayerApp`
- RPC: `FileManagerRpc`

## MVP

- Open video file URL/path through safe serving.
- Play/pause.
- Seek.
- Volume.
- Fullscreen.

## Later

- Subtitles.
- Playlist.
- Hardware decode diagnostics.
- Stream URLs.
