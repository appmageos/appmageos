---
title: Scanner Development
description: Component fields, model, shared peripheral RPCs and test boundaries.
guide: developer
version: 0.4.0
last_updated: 2026-12-25
maturity: preview
---

<!-- Generated from subsystems/web-runtime/apps/scanner/docs/development.md by just agent-catalogue. Edit that source, not this publication input. -->


Specification: `project/docs/architecture/specs/scanner-app-agent-control.md`

# Development

The root under `src/client/components/` owns rendering and the command/state fields.
`ScannerModel` holds the scanners, what the chosen one offers, and the settings. It starts a
scan and then asks how it stands. Buttons and the Assistant use the same commands.

The scan and the document at hand belong to the session, not to the window:

- `system-ui-server/src/server/helpers/scan-desk.js` runs `scanimage`, one scan at a time. It
  reads the progress, ends a silent scan, cancels, checks each page, and saves. The scan is
  also in the list of background tasks, where it can be cancelled too.
- `scan-options.js` reads what the scanner offers from `scanimage --all-options` and makes the
  arguments of a scan.
- `image-pdf.js` writes the PDF from the scanned pictures, without changing them. Pages in colour
  and gray are JPEGs, black and white ones are exact.
- `SystemRpc` passes the calls on. Failures have codes (`SCAN_FEEDER_EMPTY`, `SCANNER_SILENT`, …);
  `OsScannerApp` has the words for them.

The pages of the PDF at hand are kept in `~/.cache/appmage/scans` until a new document begins,
and so are pages that couldn't be saved. `OSDesktopInitService` empties the folder when the session server starts
(`scanLeftoversCleared`, once per process), as which document was at hand is known only in memory.

SANE has its own test scanner. With a `dll.conf` that contains `test` in the folder of
`SANE_CONFIG_DIR`, the desk can be tried without a real one, its feeder included.

Run `just test-app org.appmage.Scanner` and `just agent-catalogue --check` on the
source tree. Under an instance reservation, `just test-scanner-live <instance>
<resolved-uid>` switches on SANE's own test scanner for the time of the run and does every job
with it: scan, cancel, add and remove pages, save again, open. It removes the files it made. A real
scanner is never asked to scan, so what its glass holds is never read; whether a certain model
works is not tested by this. `tests/qualification.json` holds the reviewed jobs. [Back](../scanner.md).
