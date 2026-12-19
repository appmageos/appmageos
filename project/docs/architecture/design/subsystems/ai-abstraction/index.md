---
title: AI Abstraction Subsystem
description: Specifications for the universal local AI API, Knowledge Base, and built-in assistant.
status: active
author: architecture-team
date: 2026-06-14
guide: architecture
version: 0.1.0
last_updated: 2026-06-14
maturity: concept
---

# AI Abstraction Subsystem

AppMageOS is "AI-first." Instead of individual apps shipping their own LLMs, the OS provides a central abstraction layer that all local apps can utilize.

## 1. Universal AI Gateway
*   **Technology:** An OS-level API daemon exposing standard OpenAI-compatible endpoints on `localhost`.
*   **Backend Toggling:** Users can seamlessly toggle the backend to process requests locally (using **Ollama** or **vLLM** running as systemd services) or route them to a remote cloud provider (e.g., OpenAI, Anthropic) based on battery, hardware constraints, or privacy needs.

## 2. Centralized Knowledge Base (Vector DB)
*   **Technology:** A lightweight local vector database (e.g., Chroma or Qdrant).
*   **Functionality:** The OS maintains a background indexing service that ingests system state, configurations, file contents, and application data over time.
*   **Usage:** Local applications can query this gated, secure Knowledge Base to perform intelligent, context-aware tasks (e.g., the file manager semantically searching for a document based on its contents).

## 3. Shell AI Assistant
*   **Integration:** An extensible AI assistant built directly into the web-native desktop shell's panel and launcher.
*   **Capabilities:** Capable of executing complex system tasks, parsing logs, generating configurations, and assisting the user through natural language commands directly mapped to `systemd` and local utilities.
