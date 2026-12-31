---
title: AppMage Account
description: Your AppMage login, plan and AI usage, the private network between your computers, and sync across them.
guide: user
category: settings
version: 0.3.0
last_updated: 2026-12-26
maturity: preview
---

<!-- Generated from subsystems/web-runtime/apps/settings/docs/panels/appmage-account.md by just agent-catalogue. Edit that source, not this publication input. -->


# AppMage Account

Settings › **AppMage Account** is where you sign in to your AppMage Account, see your plan and AI usage, choose the
name the Store shows on your apps, see the private network between your computers, and turn on sync. Outside
services (Google, Microsoft, email, chat, cloud drives, your own AI keys) are on [Online Accounts](online-accounts.md).

The page is a list of rows: **Account**, **Remote access** (once this computer has joined an account), **Your name in
the Store**, **Private network**, **Sync across your computers** and **Advanced: server address**. Each row shows its state on the right (your plan
and computers in use, On or Off, Connected); click a row to open it and see its actions.

## Your AppMage Account

The **Account** row is your own AppMage Account. It covers the store,
your plan's AI allowance and cloud storage, and reaching this computer from anywhere.

1. Click **Add AppMage Account**. The AppMage sign-in page opens in the Browser,
   with its address showing.
2. Sign in or sign up there. **Sign in with Google** works too.
3. Check what AppMageOS asks for and click **Allow**. Leave **Join this computer
   to my account** ticked to add this computer to your account at the same time.
   You don't need a joining key. The page shows how many computers your plan
   allows and how many are in use.
4. Come back to Settings. The card updates by itself: your email, your plan, and
   whether this computer joined. If your plan has no free computer seat, the
   card says so. The account is still added.

When you're done, the Browser tab says "You're signed in" and whether this
computer joined. You can close it.

A computer belongs to one AppMage Account. Anyone can still sign in with their
own AppMage Account on their own login here: their settings and data follow
them, but signing in never changes which account the computer belongs to, and
reaching or managing the computer stays with people in its own account. Only an
administrator of this computer can join it to an account, and it must leave its
current account first. A second person on a joined computer sees it as joined.

**Sign in on another device** is for when you'd rather use your phone or
another computer. The card shows a QR code, an address and a short code. Scan
the QR code (or open the address and type the code), sign in there and click
**Allow** on the same page as above. This computer finishes signing in by
itself. **Cancel** stops the code from working. Codes last ten minutes.

**Sign out** ends this computer's sign-in and removes it from your keyring.
The computer stays joined to the account. Your password never passes through
Settings: you only type it on the AppMage page in the Browser. The saved
sign-in is kept in your keyring.

### Sync across your computers

The **Sync across your computers** row (its switch turns sync on or off) brings your
settings, Browser bookmarks and open tabs, apps, Wi-Fi networks and online
accounts to every computer where you sign in to the account. Everything is
locked on the computer before it leaves, with a key the AppMage service never
sees: see [How sync keeps your data safe](sync-safety.md).

- **Choose what syncs.** After you sign in, pick the categories and click
  **Start syncing**. Copied text and Browser history are off until you turn
  them on. You can change the choice later on the same card.
- **The first time**, your account's saved setup comes to the computer. If a
  setting here was different, the old value is kept in the settings history,
  so you can undo it. After that, changes go both ways.
- **Save your recovery code** when the card shows it (Copy or Print, then
  **I've saved it**). Later, **Show recovery code** asks for your password.
- **On a new computer**, choose **Approve on another device** (allow it on a
  computer that already syncs, or in the AppMage Link phone app, when both show
  the same six-digit code) or **Use your recovery code**.
- **Apps, Wi-Fi and accounts from your other computers** wait on the card:
  **Install**, **Join**, or **Tap to finish signing in** for Google and
  Microsoft. Turn on **Install my apps here automatically** or **Join my
  saved Wi-Fi networks here automatically** to skip the step.
- Tabs open on your other computers are in the Browser's menu under **Tabs on
  <computer>**.
- One AppMage account per login: to link a different one, sign out first.
- **Clear synced data** forgets everything synced and makes a new key; your
  other computers then need the new recovery code. Files don't go through
  sync, and saved passwords don't sync yet.

### Private network

The **Private network** row shows whether this computer's private network is connected, and its address. Its details
and the mesh switch are on [Mesh Settings](mesh.md#private-network).

### Advanced: server address

Most people never need the row **Advanced: server address**, so it is closed. It shows the address of the AppMage server
that this computer uses for joining an account, the private network, the App Center's catalogs and subsystem downloads.
**Default** means the official one, **Custom** one that was set here, for an organization that runs its own server.

Changing it is for an administrator: click **Unlock**, type the address (it starts with https) and click **Save**.
**Reset to default** goes back to the official one. AppMageOS first checks that it really is an AppMage server; if it
isn't, the address stays as it was. While the computer is joined to an account the address is locked: first click
**Leave the account** in the **Account** row.

Until version 0.4 this was a page of its own, **Portal Connection**.
