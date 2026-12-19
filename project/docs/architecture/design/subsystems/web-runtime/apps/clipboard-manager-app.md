---
title: Clipboard Manager App
description: Clipboard history, search, pinning, and privacy controls.
status: active
date: 2026-06-17
guide: architecture
version: 0.1.0
last_updated: 2026-06-17
maturity: concept
---

# Clipboard Manager App

## Purpose

Provide clipboard history and paste management while respecting privacy and secure content boundaries.

## Framework Starting Point

- Component: `ClipboardManagerApp`
- Service: `ClipboardService`
- RPC: `ClipboardRpc`

## MVP

- Show recent clipboard entries from available host integration.
- Copy selected entry back to clipboard.
- Clear history.

## Later

- Search.
- Pin.
- Exclude passwords and sensitive apps.
- Rich content previews.
- Per-app policy.
