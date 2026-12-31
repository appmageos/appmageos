---
title: Users & Access Control
description: Who in your AppMage Account may open remote sessions on which computers, with access profiles.
guide: user
version: 0.3.0
last_updated: 2026-12-13
maturity: preview
---

# Users & Access Control

People in your AppMage Account are **admins** or **members**. Admins reach
every computer in the account. A member reaches the computers they joined
themselves, and the computers an admin gives them with an **access profile**.

## Access profiles

Open **Account › Access profiles** in AppMage Link (admins only). A profile has:

- **Name**, for example *Family laptops* or *Helpdesk*.
- **Computers** it covers.
- **Sessions** it allows: **Shadow** (the desktop that is already signed in),
  **Private** (a separate session started at the computer's own login screen)
  and **VM console**.
- **Members** it is assigned to.
- **Login**: by default, the login each member linked on that computer
  (Settings › Online Accounts on the computer). Until a member links a login
  there, the profile lets them see the computer but not sign in to it. An
  admin can name one login for the whole profile, or a login per computer
  (the field under each chosen computer).

Saving a profile changes the computers it covers at once. Deleting it, or
taking a member out, takes that access away on every computer.

## On the Machines screen

Each computer's **Configured User Access** section lists the remote logins
it has (its owner, the account admin and each profile's members) and, for
admins, **which access profiles reach it**. An admin or the computer's owner
can still turn one entry off on that computer, or pick the login of the
owner's and admin's entries. Members are given or taken access only in a
profile.

## Moving from per-computer access

Access an admin gave a member on one computer before access profiles became
a profile named *Remote access for* that member, covering the same computers
with the same logins. Members reach exactly what they reached before.
