---
schemaVersion: 1
id: architecture/specs/calculator-app-agent-control
title: Calculator App Agent Control
description: Calculator component-owned commands, shared human and agent execution, and supported job boundaries.
guide: architecture
version: 0.2.0
created: 2026-10-03T22:57:33.532Z
updated: 2026-10-04T04:30:00.000Z
tags:
  - agent-control
  - built-in-apps
  - calculator
links:
  - architecture/specs/built-in-app-agent-manifest
last_updated: 2026-12-24
maturity: preview
---

# Calculator App Agent Control

## Status

Qualification implementation for `org.appmage.Calculator`.
The package migration replaces its automation-only Feature/Registry files with the
[component-owned helper API](../design/subsystems/web-runtime/app-spec.md).
Calculator now owns `apps/calculator/`, including its manifest, layout,
`src/client/components/OsCalculatorApp.js`, model, shortcuts, docs and tests.
Host and installed migration tests pass. Historical acceptance
below remains distinct from evidence for the changed source.

## Architecture & Shared Contract

Calculator follows the shared execution hierarchy:

```text
component-owned command/state helpers
  → shared ApplicationContract executor (automatically mounted by ComponentBase)
  → CalculatorModel math/history + semantic UI binding (bindCommand)
  → DOM presentation (display panel, responsive keypads, history tape)
```

Both human interaction (buttons, window menus, keyboard shortcuts) and agent automation converge on the exact same domain execution paths:

1. **Math/History Model (`CalculatorModel`)**:
   - Single source of truth for arithmetic/scientific calculation, display state, and local history persistence.
   - Evaluates expressions safely using a mathematical token validator, auto-balancing parentheses and preventing arbitrary code execution.
   - Maintains formula formatting (`<expression> =`), numeric formatting, and error state transitions without invalid string concatenation.
   - Manages localStorage persistence for the history tape, capped at 30 items.

2. **Root Component (`OsCalculatorApp`)**:
   - Owns inline `command(metadata, execute)` and `state(metadata, read)` fields.
   - Uses bounded schemas, state subscriptions and verifiers against the real
     math/display/history model; no second command implementation.
   - Base-class lifecycle handles UiController registration, readiness and cleanup.

3. **Shared UI & Shortcut Bindings**:
   - Interactive UI elements (AC, Equals, Sci toggle, Hist toggle, Clear history, and history entry rows) use `bindCommand` from `ComponentBase`.
   - The Clear history button dynamically syncs its `disabled` state with history tape availability via model notification subscriptions.
   - Keyboard events are managed by `CalculatorShortcutManager` with explicit `attach()` and `detach()` lifecycle methods to guarantee zero memory leaks when windows are destroyed.

## Supported User Jobs & Semantic Capabilities

| Job ID | Semantic Command / State | Schema Input | Verified Outcome |
| :--- | :--- | :--- | :--- |
| `input-keypad-action` | `calculator.input` | object `{ action, value? }` | Display reflects inputted digit, operator, function, decimal, negation, or backspace. |
| `calculate-expression` | `calculator.evaluate` | string (max 128) | Display matches formatted formula and finite result; history tape records entry. |
| `clear-display` | `calculator.clear` | empty object | Display value resets to "0", formula resets to empty; history tape remains intact. |
| `set-scientific-view` | `calculator.scientific.set` | boolean | Scientific keypad grid toggles active state and updates menu checkmarks. |
| `set-history-view` | `calculator.history.set-visible` | boolean | History tape panel toggles active state and updates menu checkmarks. |
| `list-history` | `calculator.history.list` | empty object | Returns array of at most 30 history entries `{ index, formula, result }`. |
| `select-history-entry` | `calculator.history.select` | object `{ index, formula, result }` | Restores historical formula and result; rejects stale targets with `STALE_TARGET`. |
| `set-angle-unit` | `calculator.angle.set` | object | Trigonometric functions read angles in degrees (the start value) or radians; the display shows which. |
| `clear-history` | `calculator.history.clear` | empty object | Clears history tape; verifies empty count; disables UI clear button. |

### Meaningful State Readers

- `calculator.state`: Synchronously returns current `{ formula, value, isScientific, isHistoryOpen, historyCount, hasError }`.
- `calculator.history`: Synchronously returns `{ entries: [...] }`.

## Capability Inventory & Honest Gaps

- **Implemented Modes**: Standard arithmetic mode, Scientific mode, and collapsible History tape.
- **Implemented Operations**: Addition, subtraction, multiplication, division, exponentiation (`^`), trigonometric functions (`sin`, `cos`, `tan`), logarithms (`log`, `ln`), square root (`√`), negation (`±`), decimals (`.`), parentheses, and constants (`π`, `e`).
- **Unavailable Capabilities**:
  - **Memory Registers**: Memory storage (`MC`, `MR`, `M+`, `M-`) is currently not implemented in the UI or backend.
  - **Factorial**: Factorial (`!`) is not implemented on the scientific keypad.
  - **Unit Conversion**: Calculator does not support currency, unit, or measurement conversions.
  - **Generic Menu Fallback**: `app.menu.invoke` reports invocation only; all user-facing toggles are covered by verified commands.

## Host & Live Verification

Run `just test-app org.appmage.Calculator` for the 18 app-owned tests and,
`just test-calculator-live <instance> <active-uid>` on a dev instance for the
real native window.
All 18 tests also passed from the installed package. The legacy root component
is absent in the VM, proving the launch did not fall back to its old location.
Canonical usage/development guidance lives in `apps/calculator/docs/`.

- **Host Unit & Shared Suite**: `tests/calculator-agent-control.test.js` (17 tests covering contract schemas, calculation precedence, scientific functions, unified error evaluation with Error display parity, history tape sanitization and bounding, keypad button command bindings, semantic UI bindings, shortcut modifier guards, shortcut lifecycle disposal, and boundary input validation).
- **Layout & Proportions**: `tests/calculator-layout.test.js` (validates responsive layout rules and compact container constraints).
- **Live Qualification**: `just test-calculator-live <instance> <uid>` against a dev instance after an app-only sync.

### Live verification & qualification

The Calculator jobs pass **installed development qualification**: the live
contract passes on a dev VM and on real hardware, and the host regression suite
passes. Release image qualification and cross-locale installed runs remain
separate pending gates; this does not add the absent memory/conversion features.

Current ComponentBase helper lifecycle is the sole registration owner. The
regression suite proves repeated initialization does not register twice and
component destruction cleanly removes its registrations.

`scripts/just/test-calculator-live.sh <instance> 1000` (and `scripts/test/calculator-live-contract.mjs`) creates an owned fresh window on the test machine (UID 1000) and redirects only that test domain's history to a unique fixture key. In addition to production semantic commands, the live contract verifies:
1. **Human Button Parity**: Real DOM `.click()` events on standard keypad buttons (`5`, `+`, `7`, `=`) execute shared command pipelines, updating the display to `12` and domain state synchronously. Negate (`±`), backspace (`⌫`), and clear (`AC`) button clicks are verified against DOM display.
2. **Keyboard Shortcut Parity**: Native `keydown` events (`9`, `*`, `6`, `Enter`) execute through `CalculatorShortcutManager` to calculate `54`.
3. **Error Parity & Recovery**: Human divide-by-zero (`5 / 0 Enter`) visibly displays `Error` and sets `hasError: true`; pressing `Escape` safely recovers the display to `0`.
4. **History Tape Parity**: Clicking `.osa-calc-history-item` restores the historical calculation; clicking `.osa-calc-history-clear-btn` clears the tape and disables the button.
5. **Target & Generation Verification**: Passing a mismatched generation to `os-cfg ui semantic` is rejected with `UI target generation changed`.
6. **User Isolation & Cleanup**: Proves original user history in `localStorage` remains untouched and verifies the owned window controller disconnects cleanly upon window close.
