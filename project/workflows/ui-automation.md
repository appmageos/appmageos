---
title: First-Party UI Automation (os-cfg ui)
trigger: ["drive the installer", "drive the ui", "automate the desktop", "run a ui automation job", "click through the ui for me"]
manual_name: ui-automation
---

# First-Party UI Automation (`os-cfg ui`)

For any first-party web-native surface (installer, desktop shell, Settings,
panels/overlays — anything loading our own `ApplicationClient`/
`UiController.js`), drive and inspect it directly through `os-cfg ui`. This
is the default tool for this class of work, not a fallback used only when
other approaches fail. See [`AGENTS.md` §13](../../AGENTS.md) for the full
command reference (`surfaces`, `wait-ready`, `batch`, `eval`), the
cross-process enumeration guarantee, the batch error-handling contract, and
the currently-known gaps (native dialogs, an unexplained compositor render
freeze). Read that section before running anything from this workflow if
you haven't already — this file is the *process*, that section is the
*reference*.

## Why this exists

An entire debugging session (2026-08-24) diagnosed a client-side
progress-display bug by reading server logs and asking the user for
screenshots, one at a time, back and forth — when `os-cfg ui eval` against
the live surface would have shown the actual in-memory component state
directly, in one call, with certainty instead of inference. Later in the
same session, driving a real install through the UI via `os-cfg ui`
end-to-end (welcome → language → network → profile → timezone → disk
selection → coexist strategy → review) surfaced two real, previously-hidden
bugs in a matter of minutes that manual testing alone had not caught: a
progress-bar percent mismatch, and an off-by-one in the coexist-install step
count ("step 7 of 6"). That is the standard this workflow exists to hold: a
UI automation job driven this way should be visibly faster and more
thorough than a human clicking through the same flow by hand, catching real
defects along the way, not just replaying steps.

## Steps

1. **Confirm the target surface is reachable.**
   For a development instance at the login screen, first inspect
   `just run --instance <name> -- loginctl list-sessions --no-legend` and
   `just run --instance <name> -- id -u greeter`. Use the observed greeter UID,
   not a remembered numeric UID. After login, resolve the active user session
   again: the greeter's controller is not the user's desktop controller.
   ```bash
   os-cfg ui surfaces --uid <uid>
   ```
   If it isn't listed and it should be (the app is running), use
   `os-cfg ui wait-ready <surface> --uid <uid> --timeout <ms>` rather than
   guessing at a sleep-and-retry loop.
   An empty surface list is not proof that a machine needs rebooting. Check
   the relevant session service and UI registration before disruptive recovery.

2. **Inspect before acting.** Use `os-cfg ui eval` (code in a file — see
   "Deterministic invocation" below) to read the real DOM/selectors/state
   for the step you're about to automate, rather than assuming selectors
   from reading the component source alone. Source can be stale relative to
   what's actually rendered; the live DOM is ground truth.
   Login inspection must also confirm
   `Boolean(window.webkit?.messageHandlers?.greeter)`: without this native
   bridge, the web page can perform a mock transition that does not authenticate.
   Do not put passwords in committed batches, command arguments, logs or agent
   handoffs. The secure credential channel for dev instances is
   `just instance login --instance <name> [--user <user>]` (password stored by
   the user with `just instance set-login-secret`, streamed over stdin to
   `os-cfg ui login --password-stdin`); without a stored secret, human login
   remains appropriate. Verify the new active session and ready desktop after submission,
   not merely that the login form accepted an event.

3. **Write one batch file per logical phase, not one action per call.**
   Chain `wait`/`click`/`type`/`select`/`eval` steps together in a single
   JSON file and run it with one `os-cfg ui batch` call. One `eval`/`click`
   per round trip (write file → `just write` → `just run`) is real,
   measured overhead multiplied across dozens of steps for a full flow —
   avoid it once more than two or three steps are needed in a row.

4. **Prefer `wait` over a blind `sleep`/`setTimeout` before any step that
   depends on a render having completed.** A step's own `retries`/
   `retryDelayMs` (see AGENTS.md §13) covers a step racing a still-in-flight
   response; a `wait` step with an explicit `selector`/`state` covers
   waiting for a view transition. Fixed sleeps are the fallback when
   neither applies, not the default.

5. **Mark genuinely non-critical steps `"optional": true`** (a toast that
   may or may not still be visible, a background prefetch) rather than
   letting their failure abort the whole batch, or rather than omitting
   them from the batch's own failure accounting entirely.

6. **After the batch runs, always look at `results`, not just the top-level
   `ok`.** A `false` top-level `ok` tells you *that* something failed; the
   per-step `results` array tells you *which* step and *why*, and what
   already succeeded before it.

7. **Distinguish managed ordinary dialogs from protected native dialogs.**
   An OS dialog names its requester from what the shell knows about the window. Request
   fields are data: they are escaped or applied as properties, never written into markup or script.
   Current `AppMageDialog.request` can route non-secret requests through
   `shell:system_overlay`; file selection uses its managed `resource_picker`.
   Inspect the installed surface first: source alone does not prove that path
   is active. A managed UI job may click actual rendered controls only after
   locking the controller generation AND transient request ID/generation to
   its authorized source app/window. Recheck both in the same UI step; refuse
   foreign, ambiguous or changed targets. Verify the domain outcome separately.
   Never fabricate a dialog result or call its resolver as a click substitute.
   Unregistered/native fallback dialogs, password/secret entry, elevation and
   real clipboard/user-activation approvals still require human participation.
   Do not use coordinate clicks or weaken a protection to make a test pass.
   Exception: on instances whose owner allows it, the administrator password
   dialog is answered with `just instance auth-prompt` (dev images: `--expect
   <action-id>`; release images: first look at the picture it saves), which
   streams the user's stored secret into the real dialog (see Dev Instance
   Tooling). Never type or handle it yourself.

8. **If the screen visibly disagrees with what `os-cfg ui eval` reports**
   (a stale frame, no cursor movement), trust the `eval` result — it talks
   directly to the page's JS over the session transport socket, independent
   of whatever the compositor is currently presenting. Don't conclude the
   guest has hung on visual evidence alone; confirm via `eval` (and
   `systemctl is-active graphical.target` / `uptime` for the OS itself)
   first. See AGENTS.md §13's "compositor render freeze" gap for the one
   confirmed instance of this so far.

## Deterministic invocation (do not skip)

Always write step code to a file first, never as an inline shell string.
Inline JS containing quotes/newlines/backslashes has to survive this
shell's own quoting, `just`'s recipe quoting, and (when going through
`just run --instance <name> --`) `qga-client.py`'s own command wrapping, all at once —
confirmed repeatedly unreliable for anything beyond a trivial
one-liner. A file sidesteps all three layers at once:

```bash
cat > /tmp/step.js <<'EOF'
return { title: document.title };
EOF
os-cfg ui eval /tmp/step.js --surface install --uid <uid>
```

## Stop conditions

- An unregistered/protected native dialog or trusted-gesture approval: hand off
  to a human (step 7 above); don't improvise a coordinate click or resolver call.
- A managed transient whose controller, request generation or source ownership
  cannot be established: stop without clicking it; never adopt the current popup.
- A surface that should be registered but isn't, even after
  `wait-ready` times out: check `os-cfg ui surfaces` is even enabled
  (`/usr/lib/appmage/development-mode` must exist — this is dev-only by
  design) before assuming the app itself is broken.
- Visual/input freeze with `eval` still responding: this is the known,
  unexplained compositor gap — report it plainly as that, don't spend
  unbounded time re-diagnosing it as something else without new evidence.
