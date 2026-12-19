---
title: Office workflows and safety
description: Bounded Writer operations, document versions and durable save verification.
guide: user
version: 0.2.0
last_updated: 2026-10-20
maturity: preview
---

<!-- Generated from subsystems/web-runtime/apps/office/docs/usage.md by just agent-catalogue. Edit that source, not this publication input. -->


# Workflows

## Draft and search

Create a Writer tab, wait for its actual document adapter to become actionable,
append bounded plain-text paragraphs and inspect verification. This edits the
document model, not arbitrary visual-caret content. The selected tab/version,
text suffix and dirty state must agree. Durable save is a separate operation.
Bounded search returns counts/version without dumping document text; zero
matches is valid and says nothing about unsupported formats or unopened files.

## Save DOCX

A selected Writer tab bound to `.docx` needs genuine native importer/exporter
readiness before saving. An untitled document may use explicit canonical absolute
DOCX Save As; the human picker remains separate. The same tab/path/version must
survive export and atomic write. Save verification re-reads the on-disk SHA-256
and checks a clean tab, not just dispatch or an optimistic dirty flag.

Save As may replace a destination: display the complete path and obtain fresh
per-invocation human authorization. Persistent wildcard permission or an invisible
picker click is not approval. Never use a real user document as a test fixture.
Import/export/fidelity, arbitrary caret editing and every Office format remain
separate qualification work; this relocation does not implement them.
