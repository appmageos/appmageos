---
title: Online Accounts CLI Reference (os-cfg accounts)
description: Complete command reference for the os-cfg accounts CLI suite, managing online accounts, multi-auth credentials, provider discovery, and AI agent permissions.
guide: user
version: 1.0.0
last_updated: 2026-12-12
maturity: preview
document_stage: production
---

# `os-cfg accounts`: Online Accounts CLI Reference

`os-cfg accounts` provides a unified, self-documenting, and machine-readable command-line interface to AppMageOS Online Accounts. It enables humans, scripts, and autonomous AI agents to discover providers, inspect credentials, toggle service capabilities, and configure AI agent access policies under strict zero-secret exposure guarantees.

The Assistant has the same `accounts` commands in its `os` tool, with the same
names and inputs, except the ones that handle a credential or the Assistant's
own access: `accounts add`, `accounts provision` and `accounts agent-use
enable|disable` are yours alone, here or in Settings > Online Accounts.

---

## Zero-Secret Contract & Credential Safety

> [!IMPORTANT]
> **Strict Protection Against Secret Leakage**:
> - **No CLI Secret Arguments**: Arguments such as `--api-key <secret>` or `--password <secret>` are strictly prohibited to prevent credential leaks into shell history, process tables (`ps aux`), or system logs.
> - **Secure Ingestion**: Secrets are ingested exclusively via masked interactive TTY prompts or standard input (`--stdin`) sourced from secure file descriptors (e.g. `/run/secrets/...` or private FIFO).
> - **Sanitized Output**: All table and `--json` outputs redact secret keys, showing only non-secret configuration metadata, connection health, and capabilities.

---

## Command Overview

```bash
os-cfg accounts
├── schema [--json]                           # Machine-readable schema of commands & providers
├── providers
│   ├── list [--category <c>] [--service <s>] [--auth-mode <m>] [--capability <cap>] [--json]
│   └── show <provider-id> [--json]
├── list [--scope <s>] [--provider <p>] [--service <s>] [--capability <cap>] [--agent-enabled] [--auth-mode <m>] [--json]
├── show <account-id> [--json]
├── status <account-id> [--json]
├── health <account-id> [--json]
├── add -p <provider> [--scope <user|device>] [-l <label>] [--stdin] [--config <json>] [--json]
├── authenticate <account-id> [--json]
├── reauthenticate <account-id> [--json]
├── test <account-id> [--json]
├── pause <account-id> [--json]
├── resume <account-id> [--json]
├── remove <account-id> [--lose-unsent <count>] [--json]
├── services
│   ├── list <account-id> [--json]
│   ├── enable <account-id> <service> [--json]
│   └── disable <account-id> <service> [--json]
├── agent-use
│   ├── show <account-id> [--json]
│   ├── enable <account-id> [-s <s1,s2>] [--json]
│   └── disable <account-id> [--json]
├── defaults
│   ├── list [--json]
│   ├── set <service> <account-id> [--json]
│   └── clear <service> [--json]
└── assignments
    └── list <account-id> [--json]
```

---

## 1. Schema & Discovery

### Self-Documenting Schema
Outputs a versioned, machine-readable JSON schema defining the command tree, argument options, taxonomies, and registered providers.
```bash
os-cfg accounts schema
```

### Provider Discovery
List supported providers across all 7 categories (`ai_providers`, `cloud_storage`, `coding_assistants`, `productivity_suites`, `open_protocols`, `messaging_bridges`, `telephony_voip`):
```bash
# List all providers
os-cfg accounts providers list

# Filter by capability (e.g., speech-to-text)
os-cfg accounts providers list --capability stt --json

# Filter by category
os-cfg accounts providers list --category ai_providers

# Show details and authentication spec for a provider
os-cfg accounts providers show openai
```

---

## 2. Account Introspection

### Listing Connected Accounts
```bash
# Human-readable table
os-cfg accounts list

# Filter by scope (user vs. device)
os-cfg accounts list --scope user

# Filter accounts permitted for AI agent usage
os-cfg accounts list --agent-enabled --json

# Filter accounts with specific capabilities
os-cfg accounts list --capability llm --json
```

### Inspecting Account Status & Health
```bash
# Show account configuration and capabilities (zero secrets)
os-cfg accounts show acc_openai_123

# Check operational sync timestamps and paused state
os-cfg accounts status acc_openai_123 --json

# Run live network and authentication reachability probe
os-cfg accounts health acc_openai_123
```

---

## 3. Account Lifecycle Management

### Adding Accounts

#### Interactive Masked Input
```bash
os-cfg accounts add --provider openai --label "Work AI"
# Prompts: Enter API Key for OpenAI: [masked input]
```

#### Secure Stdin Ingestion
Read secrets directly from secure memory-backed files or secret stores:
```bash
cat /run/secrets/openai_api_key | os-cfg accounts add --provider openai --label "Production OpenAI" --stdin
```

For structured multi-field credentials (e.g., S3 storage):
```bash
cat /run/secrets/s3_credentials.json | os-cfg accounts add --provider s3-storage --label "Backups" --stdin
```

### Pausing & Resuming Synchronization
```bash
# Pause background synchronization
os-cfg accounts pause acc_google_123

# Resume synchronization
os-cfg accounts resume acc_google_123

# Sync its mail, contacts and calendars now, or only one of them
os-cfg accounts sync acc_google_123
os-cfg accounts sync acc_google_123 --service mail
```

`sync` ends with an error when a service couldn't be synced, and names it.

### Testing Connection & Removing
```bash
# Test connection
os-cfg accounts test acc_openai_123

# Remove account and revoke tokens
os-cfg accounts remove acc_openai_123
```

---

## 4. Service Capabilities & AI Agent Access

### Service Toggles
```bash
# List services on an account
os-cfg accounts services list acc_google_123

# Enable or disable individual services
os-cfg accounts services disable acc_google_123 calendar
os-cfg accounts services enable acc_google_123 mail
```

### AI Agent Access Policy
Control whether autonomous AI agents are permitted to use this account's capabilities:
```bash
# Inspect agent access permissions
os-cfg accounts agent-use show acc_google_123

# Grant agent access to specific services
os-cfg accounts agent-use enable acc_google_123 --services mail

# Revoke agent access completely
os-cfg accounts agent-use disable acc_google_123
```

---

## 5. Service-Scoped Defaults

Configure default accounts on a per-service basis without ambiguous global routing:
```bash
# List service defaults
os-cfg accounts defaults list --json

# Set default account for mail
os-cfg accounts defaults set mail acc_google_123

# Clear default account for mail
os-cfg accounts defaults clear mail
```
