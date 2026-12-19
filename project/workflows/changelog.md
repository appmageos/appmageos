---
title: Changelog Maintenance
trigger: ["update the changelog", "add a changelog entry"]
manual_name: changelog
---

# Changelog Maintenance

Rules for `CHANGELOG.md` between releases. See
[Release Engineering §3](../docs/architecture/specs/release-engineering.md#3-changelog-vs-release-notes--two-files-different-publish-timing)
for why this file and `project/docs/user/release-notes.md` are kept separate.

## When to add an entry

Any PR/commit that changes user-visible or operator-visible behavior adds an
entry to `CHANGELOG.md`'s `## [Unreleased]` section, in the same change —
not reconstructed later from memory or git history. Internal refactors with
no observable behavior change do not need an entry.

## Steps

1. Open `CHANGELOG.md`.
2. Under `## [Unreleased]`, find or create the matching category heading:
   `### Added`, `### Changed`, `### Deprecated`, `### Removed`, `### Fixed`,
   `### Security`. Use exactly these six — no ad hoc categories.
3. Add one bullet, written for a reader who wasn't in the room: state what
   changed and, if not obvious, why it matters — not implementation detail.
4. Do **not** touch `project/docs/user/release-notes.md`. That file is only
   ever written by the release cutover step (maintainers' release process). Editing it here is a
   violation of the process this workflow exists to protect.

## Stop conditions

- If `[Unreleased]` doesn't exist at the top of the file, something already
  went wrong (a release cutover step was likely skipped) — halt and report
  rather than recreating it silently.
