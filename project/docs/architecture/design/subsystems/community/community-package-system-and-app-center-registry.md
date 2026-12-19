---
title: Community Package System and App Center Registry
description: Specification for the appmage.toml package manifest, the OSPortal registry API, the AppCenter install/update lifecycle, and the community review and governance pipeline.
status: draft
date: 2026-06-29
guide: architecture
version: 0.1.0
last_updated: 2026-06-29
maturity: planned
---

# Community Package System and App Center Registry

## Overview

The community package system provides a governed, GPG-signed supply chain for distributing community content (themes, applets, web-native apps, config profiles, language packs, and subsystem extensions) through the AppCenter app and the OSPortal registry. It defines the package manifest format, the review pipeline, the trust tiers, and the update lifecycle.

## Package Manifest: `appmage.toml`

Every community package is described by a top-level `appmage.toml` file. This is the canonical input to the review pipeline and the registry.

```toml
[package]
id          = "org.example.mytheme"          # reverse-DNS, globally unique
name        = "My Theme"
version     = "1.2.0"                        # semver
type        = "theme"                        # see Package Types below
description = "A sleek dark theme with amber accents."
author      = "Jane Doe"
email       = "jane@example.com"
license     = "MIT"
homepage    = "https://example.com/mytheme"
repository  = "https://github.com/example/mytheme"
min_os_version = "1.0.0"

[package.assets]
screenshots = ["screenshots/dark.png", "screenshots/light.png"]
icon        = "icon.png"

[package.permissions]
# For applets and apps only — declare required RPC/capabilities
rpcs        = ["DesktopWindowRpc.getWindowList"]
filesystem  = []  # [] means no fs access; "home-read" | "home-write" | "full"

[package.dependencies]
# Other package IDs this depends on
packages    = []
```

### Package Types

| `type` | Content | Permissions Allowed |
|---|---|---|
| `theme` | `theme.css`, `window-manager.conf`, `fonts.conf` | None |
| `applet` | JS component(s) for panel or desktop surface | Declared RPCs only |
| `app` | AppBuilder web-native app bundle | Declared RPCs + filesystem scope |
| `config-profile` | JSON/YAML config bundle | None |
| `language-pack` | `.po` / `.json` translation files | None |
| `subsystem` | Systemd unit, scripts, sysext image | Full — requires org or elevated review |

## Trust Tiers

Packages are assigned a trust tier that determines the review depth, AppCenter UI treatment, and install warnings shown to the user.

### Official
- Maintained by the AppMageOS core team.
- Distributed from the OS image or the trusted registry namespace (`org.appmage.*`).
- No install warning shown.

### Verified
- Community-maintained, passed full human review.
- GPG-signed by the submitter's AppMageID key, countersigned by a designated reviewer.
- AppCenter shows a verified badge. No install warning.

### Community
- Self-published. Passes automated checks only.
- GPG-signed by the submitter only.
- AppCenter shows a "Community — use at your own risk" notice.
- `subsystem` type is **not** allowed at this tier.

### Enterprise
- Published by a verified organization (see [Fleet Management and Enterprise OSPortal](fleet-management-and-enterprise-osportal.md)).
- Private registry namespace, accessible only to enrolled org members.

## Review Pipeline

All non-`Community` tier submissions go through the review pipeline. The pipeline is designed to be deterministic and largely automated, with human sign-off only at the final gate.

```
Submit via appmage-cli
        │
        ▼
[STAGE 1] Automated Static Analysis
  • appmage.toml schema validation
  • GPG signature verification against AppMageID
  • License SPDX check
  • JS/CSS linter (applets, themes, apps)
  • Dependency graph resolution (no circular deps)
  • Screenshot format and count check
        │
        ▼
[STAGE 2] Sandboxed Execution Check (applets & apps)
  • Load in isolated WebKitGTK sandbox
  • Verify declared permissions match actual RPC calls
  • Check for undeclared localStorage keys or network calls
  • CSP violation scan
        │
        ▼
[STAGE 3] AI-Assisted Review
  • LLM-assisted code review for obvious malicious patterns
  • Consistency check: description matches content
  • Duplicate / plagiarism check against existing packages
  • Flags items requiring human attention
        │
        ▼
[STAGE 4] Human Sign-off (Verified tier only)
  • Designated reviewer approves or requests changes
  • Subsystem packages require two reviewers + security audit
        │
        ▼
Published to Registry
```

Submitters receive automated status updates at each stage. Failure at any stage produces a structured report with actionable feedback.

## AppCenter Integration

### Browsing and Discovery

AppCenter fetches package metadata from the OSPortal registry API. The UI presents:

- **Featured this week** — curated picks (editorial + algorithmic).
- **Trending** — downloads + ratings in the last 7 days.
- **Categories** — Themes, Applets, Apps, Profiles, Language Packs, Subsystems.
- **Search** — full-text over name, description, and tags.
- **Recommendations** — based on installed packages and usage patterns.

### Installation Lifecycle

```
User clicks Install
        │
        ▼
AppCenter fetches package manifest and latest release artifact URL
        │
        ▼
Verify GPG signature against OSPortal-published public key
        │
        ▼
Download artifact to /var/cache/appmage/packages/<id>/
        │
        ▼
Apply by type:
  theme      → copy to ~/.config/appmage/themes/<id>/; reload appearance
  applet     → install as an `ext:` extension (sandboxed frame, no token or bridges; app-spec §11)
  app        → install to ~/.local/share/appmage/apps/<id>/; register in app registry
  profile    → offer preview then apply via OSConfigurationService
  lang-pack  → copy to /usr/share/appmage/i18n/<locale>/; reload TranslationManager
  subsystem  → privilege-escalate; install systemd unit + sysext; enable
```

### Update Daemon

A background systemd user service (`appmage-update-check.timer`) polls the OSPortal API for new versions of installed packages. On update available:

- Silent background download to cache.
- Notification in the OS notification center: "3 updates available."
- User reviews and applies from AppCenter.

Updates use **delta patches** where possible (binary diff of the package artifact) to minimize bandwidth.

### Offline Behavior

AppCenter caches the package metadata index locally (refreshed every 24 hours or on demand). Browsing works without internet. Installation requires connectivity to fetch the artifact.

## Dependency Resolution

Config profiles and apps may declare dependencies on other packages. AppCenter implements a resolver before install:

1. Walk the dependency graph from the manifest.
2. Identify packages not yet installed.
3. Present the user with the full dependency list before any download begins.
4. Install dependencies in topological order.

Circular dependency graphs are rejected at the registry submission stage.

## Versioning and Changelog

- Packages follow semver (`MAJOR.MINOR.PATCH`).
- Contributors must write a changelog entry for every published version. The changelog is stored in the registry and surfaced in AppCenter's package detail page.
- AppCenter shows the diff of versions installed vs latest, including the intervening changelogs.

## Takedown and DMCA Policy

- Any user can report a package via OSPortal. Reports are triaged within 48 hours.
- Confirmed malicious packages are immediately delisted and added to a blocklist. Installed instances are flagged via the update daemon with a security warning.
- DMCA takedown requests are processed within 14 days per legal obligation.
- The OSPortal admin interface provides a one-click delisting + blocklist action for moderators.

## Breaking Change Policy

When the OS API changes in a way that breaks existing community packages (e.g., AppBuilder framework major version bump):

1. A deprecation notice is published on OSPortal with a migration guide and a sunset date (minimum 6 months).
2. The registry API returns a compatibility warning for packages targeting the old API.
3. AppCenter surfaces a "may have compatibility issues" label on affected packages.
4. After the sunset date, incompatible packages are moved to an "archived" state — still downloadable but no longer shown in main browsing.
