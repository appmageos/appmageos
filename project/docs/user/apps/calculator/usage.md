---
title: Using Calculator
description: Expression notation, scientific view, history and safe agent operation.
guide: user
version: 0.2.0
last_updated: 2026-12-14
maturity: preview
---

<!-- Generated from subsystems/web-runtime/apps/calculator/docs/usage.md by just agent-catalogue. Edit that source, not this publication input. -->


# Using Calculator

Open Calculator from App Launcher, or use the existing quick launcher and search
for `calc`. The Scientific Mode toggle in the title bar (or the View menu) opens
the scientific keypad. The History Tape toggle in the title bar (or the View
menu) opens the history tape; sequential calculations can continue
from the last result by pressing an operator.

The window fits its mode: a compact standard calculator, wider for the scientific
keys, and wider again for the history tape. Once you resize the window yourself it
keeps your size, and the layout adapts inside it: in a narrow window the scientific
keys fold into two rows above the keypad, and the history tape opens as a panel over
the calculator with its own close (×) button.

Enter an expression with the keypad or keyboard, then press Enter or Equals.
Normal arithmetic precedence applies. Scientific notation includes `sin(...)`,
`cos(...)`, `tan(...)`, `log(...)`, `ln(...)`, `√(...)`, powers with `^`, and
constants `π` and `e`. Use `√(81)`, not `sqrt(81)`. Division by zero, invalid
syntax and non-finite results produce an Error display; Clear/Escape recovers.

Scientific and history toggles change internal view state, not the `/calculator`
entry route. Selecting history restores the inspected entry; automation uses
the entry's index/formula/result together to reject stale selections. Clearing
the display leaves history intact. Clearing history deletes the current user's
Calculator tape, so do not use it as a discovery or smoke-test operation.

Agent success means verified display/model state, not just a dispatched click.
Generated contracts describe the supported commands and bounded state readers;
follow structured operations first, semantic controls second, raw UI only as a
diagnostic/fallback. On stale target or ambiguity, inspect and resolve again—do
not silently retarget or repeat an uncertain mutation.

Memory registers, factorial and unit/currency conversion are not implemented.
No network or elevated access is required for normal calculations.

| Key | Operation |
| --- | --- |
| `0`–`9`, `.` | Digits and decimal point |
| `+`, `-`, `*`, `/`, `^` | Arithmetic and powers |
| `(`, `)` | Parentheses |
| `Enter`, `=` | Evaluate |
| `Backspace` | Delete last character |
| `Escape`, `c` | Clear the current display |

History belongs to this machine's application WebView storage; it is not a
cross-device backend. Evaluation adds a history record even when an agent initiates
it. Clear is disabled when the tape is empty. Window close/minimize/maximize are
shared desktop/window operations, not Calculator-specific commands.

[Calculator overview](../calculator.md) · [Development](development.md)
