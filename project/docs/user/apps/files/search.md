---
title: Files search
description: Owned filename/content regex searches with bounded results and explicit completion.
guide: user
version: 0.2.0
last_updated: 2026-10-20
maturity: preview
---

<!-- Generated from subsystems/web-runtime/apps/files/docs/search.md by just agent-catalogue. Edit that source, not this publication input. -->


# Files search

Search belongs to the current folder and tab. The toolbar offers filename or
content mode, recursive selection and an extension filter. Queries are native
regular expressions, not an inferred natural-language search. Filename matching
is case-insensitive; content matching is case-sensitive. Invalid expressions and
backend failures remain failures, not empty successful searches.

Starting a search verifies admission and ownership, not completion. Read its
phase, then inspect the exact search ID against the backend. A terminal result
must agree with the current stream. A truncated result is not exhaustive success.
State summaries exclude query/file contents; bounded result readers require an
explicit opt-in for content snippets.

Cancellation targets only the owned search child. Changing tab/folder or closing
the window retires that search; late responses cannot adopt the new view. Clear
retires it and restores a completed folder listing. See [usage](usage.md) and
the generated contract for current limits and schemas.
