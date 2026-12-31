---
title: Using Scanner
description: Find a scanner, scan pictures or a document of several pages, and what is said when something fails.
guide: user
version: 0.4.0
last_updated: 2026-12-23
maturity: preview
---

<!-- Generated from subsystems/web-runtime/apps/scanner/docs/usage.md by just agent-catalogue. Edit that source, not this publication input. -->


# Using Scanner

## Find the scanner

Scanner looks for scanners when it opens. A network scanner can take 20 seconds to answer;
the window says that it is searching. "No scanner was found" is only shown when the search
ended without one. A search that failed or took too long says so, with **Search again**.
The Refresh button in the title bar searches again at any time.

While a scan runs, the scanner and the settings can't be changed, neither in the window nor by the
Assistant. A second window shows the scan that runs.

With several scanners, choose one in the list. If it disappears, another is never used
without showing it as the chosen one.

## Settings

- **Scan from:** the glass or the document feeder, one side or both, when the scanner has more than one.
- **Save as:** pictures (a PNG for each page) or a document (one PDF).
- **Colors**, **Resolution** and **Page size:** only what the scanner offers. The page size starts
  with the paper that is usual in the region of your formats. "Whole scan area" takes everything
  that the scanner can see.

## Scan

**Scan** shows the page it is at, a bar, and **Cancel**. The bar shows how far the page is when the
scanner tells it; some send a page in one piece at the end. From the document feeder all pages are
scanned. A scan ends with an error when the scanner has sent nothing for three minutes (ten
minutes from 600 dpi, which some scanners send late).

**Cancel** stops the scanner. The pages of this scan are dropped; pages scanned before stay.

Every scan is saved at once in the Scans folder of your Pictures, under its date and time. It
never replaces another file. The window then shows a small picture of each page, with **Open** and
**Show in Files**.

## Several pages in one PDF

After a scan as a document, **Add a page** scans the next page into the same PDF. The file is
complete after every page. The cross on a page takes that page out. **New document** begins a
new file with the next scan. If the PDF was changed, moved or deleted meanwhile, it is left alone
and the pages are saved as a new file. That also holds for a change made while the pages are being saved.

The document stays at hand when the window is closed and opened again, until you sign out.

## When something fails

The window says what is wrong: no paper in the feeder, stuck paper, an open cover, a busy scanner,
one that can't be reached, a full disk. When a feeder stops in the middle, the pages before that
are saved, and the window says so. The same goes for a page that arrives damaged.

If scanned pages can't be saved, because the disk is full or the folder can't be written, they are kept. Make room, then
choose **Save again**. **Drop these pages** gives them up; the document they were for stays. A new scan can only begin after one of the two. When you sign
out, pages that aren't saved are gone.

## For the Assistant

The Assistant uses the same commands as the buttons. A scan can take longer than one command:
the answer then has `finished: false`, and `scanner.state` tells how the scan goes. Never say that a scan is
saved before its status is `done`. Scan only when the person asked for it, and with the
scanner they chose. [Back](../scanner.md).
