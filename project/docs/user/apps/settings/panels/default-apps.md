---
title: Default Applications Settings
description: Which app opens web pages, mail, pictures, documents and other files, and which apps stay ready.
guide: user
version: 0.4.0
last_updated: 2026-12-25
maturity: preview
---

<!-- Generated from subsystems/web-runtime/apps/settings/docs/panels/default-apps.md by just agent-catalogue. Edit that source, not this publication input. -->


# Default Applications Settings

Open **Settings → Apps → Default Applications**. Every change is saved at once. If one can't be saved, the page says so and
shows what is stored.

## Choose an app for a kind of file

Each row is one kind of file or link: web pages, mail, calendars, contacts, folders, text, pictures, audio, video, PDF
documents and the terminal. The list of a row holds the installed apps that can open it. When no installed app can, the row
says **No installed app opens this**.

An app you choose is used for every type of the row that it can open. For example, a picture app that knows no SVG files
leaves those to the app that opened them before.

## Choices you made while opening a file

**Your choices for other file types** lists what you chose with **Always open** in the Open With window. Change the app
there, or press the cross to be asked again.

## Add a kind of file

Give a name and a file type such as `application/rss+xml`, then press **Add**. The bin removes a row, together with the app
chosen for it.

## Windows and tabs

- **Open Files & Folders in Tabs** opens them in a window that is open already, not in a new one.
- **Mini window position** is where an app goes in mini mode.
- **Show what the Assistant does** outlines the window or setting the Assistant changes.
- **Keep apps ready** keeps some apps loaded in the background, so they open at once. Turn one off to save memory.
