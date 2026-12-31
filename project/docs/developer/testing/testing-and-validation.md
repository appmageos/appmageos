---
title: Testing and Validation
description: Choose proportional static, unit, integration, VM, and visual checks for AppMageOS changes.
guide: developer
version: 0.3.0
last_updated: 2026-12-25
maturity: preview
---

# Testing and Validation

Validation should match the boundary changed. Syntax checks alone do not establish that a Wayland surface, systemd unit, or cross-process transport works in the guest.

Every change: run `just test-all` before a pull request. It is the one entry point CI runs
(`.github/workflows/check.yml`): documentation checks, `just agent-catalogue --check`, the
private-names check, every test in `tests/` and `scripts/`, every app's own suite and those of the
two servers. A new test file there runs by itself; one that can't run on every computer is listed
with its reason in `scripts/run-loose-tests.mjs`. For a test anywhere else,
`scripts/check-tests-are-run.mjs` (a source rule) fails until something runs it. It needs only
Node.js and Bun. Terminal's suite also needs `just pty-helper build` and Studio's needs `ffmpeg`.

## Tests have a home of their own

A test never reads or writes the folders of the person who runs it. Each run gets a new folder with a home, every XDG
folder and a runtime folder in it, and deletes it at the end (`scripts/lib/test-home.mjs`). The run has no session bus,
so it reaches no user manager and no service of the person's session either.

| How a test starts | What gives it the home |
|---|---|
| `bun test --isolate` in an app's folder or the root of the repository | the first `preload` in that folder's `bunfig.toml` |
| `npm test` in `system-ui-server`, `just test-app`, `just test-apps`, the loose tests | the runner itself |
| `node --test` | `--import` of `scripts/lib/test-home-preload.mjs`, or of `tests/test-env.js` in `system-ui-server` |
| Python and shell tests | `node scripts/with-test-home.mjs <command>` |

The preload asks the product's own path helpers (`user-data-paths.js`) where a person's data is. If one answer is
outside the test's folder, nothing runs.

A test that starts a browser gives it `env: await browserFonts(dir)` (`scripts/lib/test-browser-fonts.mjs`): only the
computer's standard fonts. In a new home Chrome otherwise reads every font first, which takes seconds.

- Setting `HOME` inside a test is too late: Bun keeps the home and the environment it was started with for
  `os.homedir()` and `Bun.spawn`.
- Start `bun test` in the app's own folder or in the root of the repository. Bun reads `bunfig.toml` only there.
- A new app with tests needs a `bunfig.toml`. `scripts/check-test-home.mjs` (build and `just sync`) fails without it,
  and on a command in the Justfile, a `package.json`, a script or a workflow that starts tests without a home.
- Code finds the session through `XDG_RUNTIME_DIR`, not through a fixed `/run/user/<uid>`. The fixed path leads a test
  to the person's own session, whose user manager knows the real home.
- A test that proves something with the real user manager imports `tests/support/real-session.js` in
  `system-ui-server` first. It gets the session back, not the home, so it names every path it uses itself.

`npm test` in `system-ui-server` runs the whole suite with Bun, one minute for each test and 45 minutes for all
(`--limit-minutes=N` changes that). For some files, name them: `bun test --isolate tests/<file>`.

| Change | Minimum useful validation |
|---|---|
| Documentation | `just check-docs`, publish, representative route checks |
| System UI client/service | package checks/tests, app-only sync, semantic UI readiness |
| Per-user gateway/session | `just test-os-core`, focused package tests, guest socket/RPC check |
| Native Rust shell | builder-container `cargo test`, full sync, guest logs and surface check |
| mkosi/systemd image content | relevant static checks and a development-VM boot test |
| Subsystem manifest | `just check-subsystems` and focused subsystem build |

Use `scripts/check-os.sh` and the development VM for empirical validation. Do not rebuild an image merely to test a change that `just sync` can safely apply.

For visual surfaces, verify at more than one output size and inspect hover, active, focus, keyboard, touch-target, overflow, and reduced-motion behavior. Capture evidence through `just screenshot` or the automated screenshot workflow when documentation assets are affected.
