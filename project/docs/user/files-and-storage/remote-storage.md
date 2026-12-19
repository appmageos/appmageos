---
title: Remote & Network Storage
description: Connecting to network shares and cloud storage services.
guide: user
category: files-and-storage
version: 0.1.0
last_updated: 2026-08-12
maturity: preview
---

# Remote & Network Storage

Connecting to network shares and cloud storage services.


## Overview

AppMageOS provides file manager tools for accessing network storage locations and remote drives across your local network.

## Connecting to Local Network Shares (Samba / NFS / SSHFS)

### Samba (SMB) Network Drives
1. Open **File Manager** &rarr; Select **Connect to Server** in the left sidebar.
2. Enter the SMB server URL: `smb://nas.local/share`
3. Enter your network username and password when prompted.
4. The network drive will appear mounted in your File Manager sidebar.

### SSHFS Remote Folders
You can mount remote SSH directories via Terminal:
```bash
sshfs user@remote-host:/remote/dir ~/RemoteDrive
```

## Cloud Drives & Object Storage

AppMageOS provides native cloud storage mounting and synchronization integrated directly with [**Online Accounts**](../settings/online-accounts.md):

### Adding Cloud Drives (S3 / B2 / MinIO)
1. In **Settings** &rarr; **Online Accounts**, connect your storage account (e.g. Amazon S3 or Backblaze B2).
2. Go to **Settings** &rarr; **Cloud Drives** (under Storage).
3. Click **Mount Cloud Drive**, select your connected Online Account, choose a remote bucket, and specify the local mount directory (e.g. `~/CloudDrive`).
4. The mounted drive appears in your File Manager with automatic background write-back caching.

### Cloud Sync & Backup
- **Path Synchronization**: Set up continuous or scheduled two-way or one-way synchronization between local folders and remote object storage in **Settings &rarr; Cloud Sync**.
- **System Backup**: Configure automated restic-powered incremental snapshots to remote storage vaults in **Settings &rarr; Backup & Restore**.
