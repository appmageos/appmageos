---
title: Calculator
description: Arithmetic, scientific calculations and a bounded local history tape.
guide: user
version: 0.2.0
last_updated: 2026-10-14
maturity: preview
---

<!-- Generated from subsystems/web-runtime/apps/calculator/docs/index.md by just agent-catalogue. Edit that source, not this publication input. -->


# Calculator

Calculator evaluates arithmetic and scientific expressions without executing
JavaScript. Standard/scientific views share one display; the optional history
tape retains up to 30 calculations in the user's profile.

- [Use Calculator](calculator/usage.md): notation, workflows and limitations.
- [Development and tests](calculator/development.md): component-owned implementation.

Agents: discover `org.appmage.Calculator` with `os-cfg contracts`, launch through
the application registry, and resolve the exact live window with `os-cfg ui`.
Read its generated command/input/state contract rather than scraping keypad
labels. Execution and verification stay bound to the resolved incarnation.
Use a new test window and isolated history for destructive history tests.
