---
title: Calculator Development
description: Source ownership, shared command bindings and repeatable tests.
guide: developer
version: 0.2.0
last_updated: 2026-12-25
maturity: preview
---

<!-- Generated from subsystems/web-runtime/apps/calculator/docs/development.md by just agent-catalogue. Edit that source, not this publication input. -->


Specification: `project/docs/architecture/specs/calculator-app-agent-control.md`

# Calculator development

`app.json` owns launch identity. `src/client/calculator-layout.js` mounts the
root component in `components/OsCalculatorApp.js`. Display and history live in
`CalculatorModel.js`; the sums themselves are read by the one parser the launcher
uses too (`@appmage/app-sdk/calculation`, source
`system-ui-server/src/client/core/CalculatorExpression.js`); Calculator-specific key mapping lives in
`CalculatorShortcutManager.js`. Neither is an automation-only layer.

The root declares `command(...)` and `state(...)` fields from
`@appmage/app-sdk`. ComponentBase mounts them after construction and owns
readiness, verification, component scoping and disposal. Buttons, menus,
shortcuts and agents use that same executor. Do not reintroduce a Feature class,
CommandRegistry, agent-only methods or a separate command inventory JSON.

Layout and window size. The layout is a container query on the
calculator's own host (`osa-calc`), not the screen, so it is right at every
window size: the scientific keys sit beside the keypad or fold above it, and the
history tape sits beside the calculator or opens as a full-height drawer.
`CalculatorWindowSize.js` holds each mode's default size and the rule that the
window follows the mode only until the person resizes it; it asks through
`OsAppShellBase.requestWindowSize`. The mode, tape and history are kept between
openings by the shared app-state memory (`static rememberedState`);
a window that opens in a remembered mode at the default size takes that mode's
size. `tests/calculator-responsive.test.js` lays the real styles out in
headless Chrome at each size.

Schemas/descriptions are extracted without importing app code. Keep meaningful
workflow/safety guidance in these linked Markdown files; generated schemas and
capability lists remain authoritative and must not be hand-copied here.

Run `just test-app org.appmage.Calculator` for package tests. The installed
fixture is `just test-calculator-live <instance> <uid>` under a test reservation;
it redirects only its fresh window's history key and closes only that window.
It covers semantic commands, actual button/keyboard bindings, error recovery,
history, stale generation and cleanup. A folder migration is not release-image
or missing-feature qualification.

The test-only `tests/qualification.json` maps reviewed user jobs to host and
installed checks. It is not an agent capability catalog or Markdown replacement.
`just qualify-app org.appmage.Calculator` checks current executed evidence;
the `--run` form needs the matching exclusive instance test reservation.
Changing model, component, shared SDK or test sources invalidates older evidence.

[Overview](../calculator.md) · [Usage](usage.md)
