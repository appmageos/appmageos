---
title: Using Print Queue
description: Exact printer and job targeting and truthful query outcomes.
guide: user
version: 0.2.0
last_updated: 2026-12-25
maturity: preview
---

<!-- Generated from subsystems/web-runtime/apps/print-queue/docs/usage.md by just agent-catalogue. Edit that source, not this publication input. -->


# Using Print Queue

Refresh (the button in the title bar) before choosing a destination or job. Failed CUPS queries are reported
as errors/stale state, never a successful empty queue. When the print system doesn't
answer, the window says so, keeps the last list it had, offers **Try again**, and asks
again by itself until there is an answer. "No printers discovered" is only shown when
the print system answered that there are none; **Add a printer** below it opens the
printer page of Settings. The list updates
by itself while the window is open. Jobs that still have to print come first and can
be cancelled; below are those the print system has finished or cancelled, which can be
printed again if it kept them.

Each job shows the name of its document, the printer, who sent it and when, and how it
stands: waiting, on hold, printing, stopped, cancelled, failed or finished. A job that
can't print says why when the printer tells it (no paper, a paper jam, no ink, an open
cover, a printer that can't be reached). The names of other people's documents are not
shown; their jobs appear by number. **Finished** means that the printer took the job, not
that the paper came out.

What fails is said in the window. Pause/resume targets a
printer name; cancel/retry targets an observed CUPS job ID, not all queues.
Only a job that hasn't ended can be cancelled, and only one that has ended can be
printed again, for the Assistant as in the window. A job that had already gone to the
printer is not reported as cancelled.

Pausing a printer, and changing someone else's job, asks for an administrator. Typing the
password may take as long as it needs: the Assistant's command then answers with
`finished: false`, and the lists show how it ended. Until then the same change of that
printer or job can't be started again, so nothing is printed twice. When the print system stops answering
in the middle of a change, it isn't known whether the change happened, and the window
doesn't say that it failed.

**Add a printer** opens Printers & Scanners in Settings. Adding or removing one changes this
computer for everybody, so an administrator is asked there: the Assistant can open the page
(`settings.panel.open`), the approval is the person's.

Agent state contains at most 128 destinations/jobs with total counts and an
explicit truncation flag, not document contents. The human model retains all
entries; use structured CUPS inspection when the summary is insufficient.
Cancellation is destructive; act only on the intended job. Retry requires a
retained job that CUPS can restart. Queue categories do not prove physical print
completion. Do not mutate another user's job merely to test the app.

The `/print-queue` URL is its launch route. Generated command/state contracts
are authoritative for input bounds and capability discovery; translated labels
are not stable targets. [Back to Print Queue](../print-queue.md).
