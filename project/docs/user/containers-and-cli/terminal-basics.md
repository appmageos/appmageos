---
title: Terminal Basics
description: Using the built-in terminal emulator and common Linux shell commands.
guide: user
version: 0.2.0
last_updated: 2026-12-24
maturity: preview
---

# Terminal Basics

Using the built-in terminal emulator and common Linux shell commands.



## Terminal Usage Guide

Open the Web Terminal Emulator (`Super + Enter`).

### Essential Shell Commands

| Command | Function | Example |
|---|---|---|
| `ls -la` | List directory contents | `ls -la ~/Documents` |
| `cd` | Change directory | `cd ~/Downloads` |
| `cp` | Copy file | `cp file1.txt file2.txt` |
| `mv` | Move / rename file | `mv draft.txt final.txt` |
| `rm` | Remove file | `rm temp.txt` |
| `htop` | Interactive process monitor | `htop` |
| `tmux` | Several shells in one tab | `tmux`, later `tmux attach` |

### Keep something running

Start `tmux` and work inside it. When the tab closes, the work goes on; `tmux attach` in a new tab brings it back. Logging out ends it.

### SSH keys

Make a key with `ssh-keygen` and use it with `ssh` or `git`. You type its passphrase at the first use; until you log out you aren't asked again. `ssh-add -l` shows the keys that are open now, `ssh-add -D` closes them.

