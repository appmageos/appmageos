---
title: AppMage Identity and Trust System
description: Design for AppMageID — the optional community identity layer powering contributor reputation, GPG-signed packages, organization enrollment, and privacy-preserving OS usage.
status: draft
date: 2026-06-29
guide: architecture
version: 0.1.0
last_updated: 2026-12-07
maturity: planned
---

# AppMage Identity and Trust System

## Philosophy

AppMageOS is privacy-first. **Local use of the OS never requires an account.** AppMageID is a purely opt-in identity layer that unlocks community features: submitting packages, posting in the forum, joining organizations, and building a contributor reputation.

The identity system must never create pressure to sign up. AppCenter browsing, installing Community-tier packages, and using all built-in OS features must work without any account.

## AppMageID

AppMageID is an account on OSPortal that represents a community contributor or an organization member.

### Registration

- Email + password, or OAuth2 via GitHub / GitLab (common for developers).
- No personal data beyond email and a chosen username required.
- Email is used only for submission notifications, security alerts, and optional newsletter. Never sold or shared.
- Accounts without any activity are deleted after 12 months of inactivity (with email warning 30 days prior).

### GPG Key Association

Every AppMageID can associate one or more GPG public keys. These keys are used to sign package submissions:

```bash
# Developer workflow
appmage login                          # OAuth flow, stores token locally
appmage keys add ~/.gnupg/my-key.asc  # Upload public key to AppMageID
# All subsequent `appmage publish` calls sign the artifact with the matching private key
```

The OSPortal registry stores the public keys. When AppCenter installs a package, it fetches the submitter's public key from OSPortal and verifies the artifact signature locally before installation. This chain of trust means the registry itself being compromised does not allow unsigned packages to be installed.

### Local OS Linking (Optional)

A user can optionally link their AppMageID to their local OS session through the Settings app. This enables:

- AppCenter showing "your submissions" and download history.
- Pre-filling author metadata in `appmage-cli`.
- Seamless auth for the `appmage publish` command without re-entering credentials.

Linking is done via an OAuth2 device flow — the user approves in a browser, a token is stored in the OS keyring (not in plain config). The OS never receives the user's password.

## Contributor Reputation

A lightweight, transparent reputation system encourages quality contributions without gamification excess.

### Score Components

| Signal | Weight |
|---|---|
| Package downloads (last 90 days) | Medium |
| Average package rating (1–5 stars) | High |
| Upvotes received on forum answers | Low |
| Flagged / confirmed violations | Heavy negative |
| Verified packages count | Medium |
| Active package maintenance (updates published) | Low |

### Trust Levels

| Level | Label | Benefits |
|---|---|---|
| 0 | New Contributor | Community-tier submissions only, manual review queue |
| 1 | Contributor | Faster review SLA (72h → 24h) |
| 2 | Trusted Contributor | Can submit Verified-tier packages, priority review |
| 3 | Maintainer | Can co-review other packages, access to OSPortal moderator queue |
| ∞ | Core Team | Full admin rights, direct publish without review |

Trust levels are computed automatically from the reputation score. Demotion can happen due to sustained violations or score decay.

## Organization Accounts

Organizations are a special account tier for businesses and institutions managing fleets. See [Fleet Management and Enterprise OSPortal](fleet-management-and-enterprise-osportal.md) for full details.

Key identity features:

- **Verified Organization badge**: Granted after identity verification (domain ownership check + manual review).
- **Organization keys**: Separate GPG keys for signing enterprise-tier packages and config profiles.
- **Member management**: Org admins invite members via email. Members can be assigned roles (admin, IT manager, end user).
- **Private registry namespace**: Org packages are only visible to enrolled members.

## Privacy Guarantees

- The OS **never phones home** about local usage, installed packages, or user activity without explicit consent.
- AppCenter update checks are anonymous pings — no user ID, no device fingerprint, just the list of installed package IDs and versions.
- If AppMageID is linked in Settings, the link can be removed at any time. Removing the link deletes the local token from the keyring immediately.
- OSPortal collects only the data necessary to operate the registry and forum. The privacy policy is published on OSPortal and is plain-language.
- OSPortal itself must be self-hostable (open source) so organizations can run a fully private instance with zero data leaving their network.

## Account Security

- Password accounts require email verification.
- TOTP 2FA is available and encouraged.
- OAuth sessions can be individually revoked from the AppMage Account settings.
- GPG key revocation: if a key is compromised, the submitter can revoke it on OSPortal. All packages signed with the revoked key are immediately flagged in AppCenter with a security warning until they are re-signed with a valid key.
- Suspicious login from a new location triggers an email alert.
