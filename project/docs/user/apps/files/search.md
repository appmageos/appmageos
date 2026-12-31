---
title: Files search
description: Owned filename/content searches with bounded results and explicit completion.
guide: user
version: 0.2.0
last_updated: 2026-10-20
maturity: preview
---

<!-- Generated from subsystems/web-runtime/apps/files/docs/search.md by just agent-catalogue. Edit that source, not this publication input. -->


# Files search

Search belongs to the current folder and tab. The toolbar offers filename or
content mode, recursive selection and an extension filter. What you type is
searched for as it is, so `c++` and `notes (1)` find those names. In a filename
search with a `*`, `*` stands for any characters and `?` for one, over the whole
name: `*.pdf`, `report*`. Filename matching is case-insensitive; content matching
is case-sensitive. A backend failure remains a failure, not an empty successful
search.

A search that failed says "The search didn't work." with **Try again**, never
"No files found". When it had found something before, the results stay and the
status bar says that some may be missing. `files.search.inspect` and the file service answer a failed search without
results with the error `SEARCH_FAILED`, not with an empty list. The system log
has a line "A search for files did not work" with the reason, without the
folder or the words that were searched for.

Starting a search verifies admission and ownership, not completion. Read its
phase, then inspect the exact search ID against the backend. A terminal result
must agree with the current stream. A truncated result is not exhaustive success.
State summaries exclude query/file contents; bounded result readers require an
explicit opt-in for content snippets.

Cancellation targets only the owned search child. Changing tab/folder or closing
the window retires that search; late responses cannot adopt the new view. Clear
retires it and restores a completed folder listing. See [usage](usage.md) and
the generated contract for current limits and schemas.
