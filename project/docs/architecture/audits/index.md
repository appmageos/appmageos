---
title: Platform Architecture Audits
description: Catalog of empirical source-level audits, gap analyses, and compliance trackers across AppMageOS subsystems.
guide: architecture
version: 1.0.0
last_updated: 2026-09-04
maturity: implemented
---

# Platform Architecture Audits

This directory contains empirical, evidence-based architectural audits and compliance trackers for AppMageOS subsystems. Each audit establishes ground truth by comparing running or committed code against platform requirements before major refactors, engine migrations, or release gates.

## Audits & Compliance Trackers

1. **[Unified Remote Streaming Architecture Audit](remote-streaming-architecture-audit.md)**
   - Comprehensive source-level audit of the existing AppMageOS remote desktop, audio, microphone, input, signaling, and SPICE streaming stack across the system runtime and OSPortal platform.
   - Serves as the baseline architectural audit for the unified Rust streaming engine: `appmage-streamd`.

2. **[Browser Implementation Audit and Remediation Plan](browser-implementation-audit-and-remediation-plan.md)**
   - Evidence-based audit of `org.appmage.Browser`, detailing release blockers, feature coverage, GTK4/WebKitGTK engine separation, Web UI chrome, and remediation exit criteria.

3. **Machines V1 Audit & Implementation Tracker**
   - Full compliance checklist and status matrix across all 85 specification sections, Stage 1 (Backend) deliverables, and Stage 2 (UI) deliverables for AppMageOS Machines.

4. **OSPortal /try + VM Streaming Integration Audit**
   - Empirical source-level audit of OSPortal, OSPortalAgentManager, machine-agent, and browser client for anonymous `/try` ephemeral VM streaming and `appmage-streamd` integration.

5. **[App Isolation Audit (December 2026)](app-isolation-audit-2026-12.md)**
   - What app, applet, extension, experience and web-page code can reach outside the RPC permission gate; two urgent gateway findings (tokenless RPC, unguarded token minting).

