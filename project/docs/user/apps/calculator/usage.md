---
title: Using Calculator
description: Expression notation, scientific view, history and safe agent operation.
guide: user
version: 0.2.0
last_updated: 2026-12-25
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
constants `π` and `e`. `sin`, `cos` and `tan` take degrees; the **Deg** key of the
scientific keypad (or **Angles in Degrees** in the View menu) changes to radians and
back, and the choice is kept. The display shows Deg or Rad whenever it matters for the
answer. Use `√(81)`, not `sqrt(81)`. Division by zero, invalid
syntax and non-finite results produce an Error display; Clear/Escape recovers.

Values written next to each other multiply: `2π`, `2(3+4)`. A minus belongs to the
whole power, so `-2^2` is -4 and `(-2)^2` is 4. Results show 12 significant digits;
very large and very small ones use a capital `E` for the power of ten (`1E-7`), and
you can type it the same way.

`%` works as on a desk calculator: added or taken away it is a part of what stands before it
(`200+10%` is 220, `80-25%` is 60), everywhere else a hundredth (`200×10%` is 20). A small `e` is always Euler's number. The ± key changes
the sign of the last number: `5+3` becomes `5-3`.

You can also type a sum into the launcher; it gives the same answer. There you can write
`sqrt(81)`, `pi`, `3e5` and thousands with commas (`1,000*2`). Angles are always in degrees
there, and its answer says so. It also reads the signs as words: `what is 12 times 14`,
`20 divided by 4`, `3 plus 4`.

The display writes numbers as Language & Region says: `1,234.5`, or `1.234,5` where the
decimal sign is a comma. There the comma key types it, and a pasted `1.234,5` is read that
way. Copying and the commands always give the plain number with a point (`1234.5`).

Ctrl+C (or **Copy** in the menu) copies the result that the display shows. Ctrl+V (or **Paste**) puts a
number or sum on it, also one with thousands separated by commas: after an operator it carries
on, otherwise it takes the place of what is there. Text that is neither is refused and
changes nothing.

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
| `%` | Percent |
| `(`, `)` | Parentheses |
| `Ctrl+C`, `Ctrl+V` | Copy the display, paste a number or sum |
| `Enter`, `=` | Evaluate |
| `Backspace` | Delete last character |
| `Escape`, `c` | Clear the current display |

History belongs to this machine's application WebView storage; it is not a
cross-device backend. Evaluation adds a history record even when an agent initiates
it. Clear is disabled when the tape is empty. Window close/minimize/maximize are
shared desktop/window operations, not Calculator-specific commands.

[Calculator overview](../calculator.md) · [Development](development.md)
