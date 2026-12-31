---
title: AppMageOS Developer Guide
description: Build, test, document, and extend the AppMageOS Technical Preview using its supported repository and VM workflows.
guide: developer
version: 0.3.0
last_updated: 2026-12-24
maturity: preview
---

# AppMageOS Developer Guide

Build AppMageOS without blurring its boundaries: immutable release images, a writable development profile, systemd-managed services, a Wayland-only desktop, and per-user web-runtime sessions.

> This manual documents the repository as it exists in Technical Preview 0.3. Architecture proposals are useful context, but they are not implementation instructions unless marked `implemented` or `preview`.

## Start here

1. [Developer Quickstart](getting-started/developer-quickstart.md): `./scripts/bootstrap.sh`, then `just test-all`
2. [Build AppMageOS from Source](building/build-from-source.md): requirements (x86_64, about 60 GB free, 8 GB RAM), steps and measured times
3. [Developer Secrets](getting-started/developer-secrets.md)
4. [Repository and Project Workflow](workflow/repository-and-project-workflow.md)
5. [Iterate in the Development VM](vm-workflow/iterate-in-the-development-vm.md)
6. [Testing and Validation](testing/testing-and-validation.md)

## Build and runtime

- [Build AppMageOS from Source](building/build-from-source.md)
- [Develop AppMageOS on AppMageOS](building/develop-on-appmageos.md): the development container, without root and without a package manager
- [Build Images and Subsystems](building/build-images-and-subsystems.md)
- [Web-Native Application Development](apps/web-native-application-development.md)
- [RPC Events and UI Automation](runtime/rpc-events-and-ui-automation.md)

## Keep the source of truth healthy

- [Documentation Workflow](documentation/documentation-workflow.md)
- [Architecture Guide](/docs/architecture)
- [User Guide](/docs/user)

The repository's `AGENTS.md` remains the definitive operational contract for automated contributors. Run `just` before inventing a one-off build or guest workflow.
