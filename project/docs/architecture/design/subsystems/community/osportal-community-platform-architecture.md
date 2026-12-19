---
title: OSPortal Community Platform Architecture
description: Architecture and scope of OSPortal — the unified community hub, package registry, documentation portal, and fleet management backend for AppMageOS.
status: draft
date: 2026-06-29
guide: architecture
version: 0.1.0
last_updated: 2026-06-29
maturity: planned
---

# OSPortal Community Platform Architecture

## Overview

OSPortal is the single canonical web platform for the AppMageOS community. Rather than scattering presence across GitHub, a separate forum, a third-party package registry, and a standalone website, OSPortal consolidates everything into one coherent service backed by the AppBuilder framework.

OSPortal serves three distinct audiences:

- **End users** — browsing themes, apps, config profiles, and getting support.
- **Contributors** — submitting, maintaining, and iterating on community packages.
- **Organizations** — managing fleets of OS instances, users, and configuration profiles.

## Core Responsibilities

### 1. Marketing and Documentation Site

OSPortal hosts the public-facing OS website including:

- Landing page, feature highlights, and release notes.
- Full documentation tree (this `project/docs/` content, rendered).
- Download center — disk images, checksums, and GPG-signed release manifests.
- Blog and changelog feed.

Documentation is generated from the repository's `project/docs/` markdown tree via a static site pipeline. Every design doc written in this repo becomes canonical public documentation automatically.

### 2. Community Package Registry

The package registry is the authoritative index of all installable community content. The AppCenter app on the OS calls this registry's API to power browsing, search, and installation. See [Community Package System and App Center Registry](community-package-system-and-app-center-registry.md) for the full registry spec.

Content types hosted:

| Type | Description |
|---|---|
| Themes | `theme.css`, window-manager config, font config |
| Panel & Desktop Applets | JS components for the shell surfaces |
| Web-Native Apps | AppBuilder-packaged apps installable locally |
| Configuration Profiles | Portable OS config bundles |
| Language Packs | Translation sets for the OS and built-in apps |
| Subsystem Extensions | Packaged subsystems (e.g., a new WinPodX driver) |

### 3. Discussion Forum

A modern, threaded discussion forum replaces the Stack Overflow / Reddit pattern with a first-party experience. Features:

- Categories: Support, Showcase, Development, Feature Requests, Announcements.
- Integrated package comments — each package page has a linked discussion thread.
- Markdown rendering with code highlighting.
- Reputation: upvotes on answers build contributor trust score (feeds the identity system).
- Moderation queue integrated with the review pipeline.

### 4. Bug Tracker

- Issues linked to packages and OS components.
- Severity and status labels, milestone tracking.
- Direct link from package pages: "Report a bug with this theme/app."
- Org-tier: private issue queues for fleet-reported bugs.

### 5. Public Roadmap and Feature Voting

A Canny-style roadmap board where users upvote feature requests. The top requests feed back into the project's task planning. This gives the community visibility into what is being built and why.

## Technology Stack

OSPortal is built as an AppBuilder framework application, consistent with the rest of the OS platform:

- **Backend**: AppBuilder services, RPC system, and Socket.io pubsub (same as `system-ui-server`).
- **Frontend**: AppBuilder web-native UI components.
- **Database**: PostgreSQL for structured data (packages, users, forum posts, orgs).
- **Object Storage**: S3-compatible store (rclone-mountable) for package artifacts, disk images, screenshots.
- **Search**: Full-text search index over packages and docs.
- **Auth**: AppMageID — see [AppMage Identity and Trust System](appmage-identity-and-trust-system.md).

## API Surface

OSPortal exposes a versioned REST/GraphQL API consumed by:

- AppCenter (package browsing, install metadata, ratings, changelogs).
- `appmage-cli` (package submission, developer auth).
- The OS AppCenter update daemon (checking for available updates).
- Organization MDM clients (fleet enrollment, config push).

### Key API Endpoints (logical)

```
GET  /api/v1/packages?type=theme&q=&sort=trending
GET  /api/v1/packages/:id
GET  /api/v1/packages/:id/versions
POST /api/v1/packages (authenticated submission via CLI)
GET  /api/v1/forum/threads
POST /api/v1/forum/threads/:id/replies
GET  /api/v1/orgs/:id/fleet
POST /api/v1/orgs/:id/config-push
```

## Deep-Link Protocol

OSPortal supports the `appmage://` custom URI scheme so web links can trigger AppCenter actions directly on the OS:

```
appmage://install/<package-id>@<version>
appmage://open-profile/<config-profile-id>
appmage://join-org/<org-invite-token>
```

The AppCenter app registers this scheme handler during OS install. Clicking a link on the OSPortal website (or any web page) triggers AppCenter to open and prompt the user.

## Contributor Wall

Inside the OS Settings app, a **Community** section credits active OSPortal contributors: top theme authors, applet developers, translators, and bug reporters. This is pulled live from the OSPortal API and rendered inside the OS — a tangible reward mechanism that builds loyalty without requiring any monetary component.

## Code of Conduct

OSPortal enforces a published Code of Conduct covering the forum, comments, and package submission process. Violations are handled via a moderation queue. Severe violations (e.g., malicious package submissions) trigger account suspension and package takedown. See the [Community Package System](community-package-system-and-app-center-registry.md) for the DMCA and takedown policy.

## Phased Rollout

| Phase | Scope |
|---|---|
| **Alpha** | Package registry API + AppCenter integration. Manual review. |
| **Beta** | OSPortal website, docs, download center, forum. |
| **v1** | Bug tracker, roadmap voting, AppMageID, contributor reputation. |
| **v1.x** | Org/fleet tier, contributor wall in OS. |
