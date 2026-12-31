---
title: Users & Account Settings
description: Managing local user accounts, user avatars, passwords, and administrative privileges.
guide: user
category: settings
version: 0.1.0
last_updated: 2026-12-25
maturity: preview
---

<!-- Generated from subsystems/web-runtime/apps/settings/docs/panels/users.md by just agent-catalogue. Edit that source, not this publication input. -->


# Users & Account Settings

Managing local user accounts, user avatars, passwords, and administrative privileges.

![Users Settings Screenshot](/docs/assets/user-guide/settings/users-main.png)

## Overview

The Users panel manages system user profiles, password updates, user avatars, and administrative privileges via `systemd-homed`.

## Profile Management

- **Account Overview**: View active user details, avatar, and system role.
- **Change Password**: Update user account credentials securely.
- **Add / Remove Accounts**: Create additional user home profiles on the system.

## Your own account

**Settings › My Account** is for your own name, login shell, photo and password. To change the password, enter the current one
first. The Assistant can change your name, shell and photo for you; the password is only for you to change.

## Your photo

**Settings › My Account › Change Photo** chooses your picture; the bin beside it takes it away. **Show my photo on the
sign-in screen** also puts it on the sign-in and lock screen, where everybody at this computer sees it. The switch is on
for a photo you choose now; a photo from before an update stays private until you turn it on. Switched off, those screens
show the first letter of your name.

Only you can show your photo there; the Assistant asks you each time before it does. An administrator can only take the
photo of another account away, in **Users**.

## Administrator or standard user

Open the person and choose **Make administrator** or **Make standard user**. An administrator can change the whole system and every account. The change counts from the person's next sign-in. This computer keeps at least one administrator who can sign in: the last one can't be made a standard user or deleted. Make another person an administrator first. This also holds for the Assistant and `os-cfg`.

## Home folder limit

Everyone's home folder shares the free space on this computer: nobody gets a fixed share, so a person can't be locked out because space was set aside for someone else.

An administrator can limit one person's home folder. Open the person in **Users** and find **Home folder limit**. It is **Off — {name} can use any free space on this computer.** by default. Turn it on and choose **Limit to {n} GB**; the panel then shows **Using {used} of {n} GB**. When a person reaches their limit, saving more fails and they see "Your home folder reached its limit of N GB. Delete files or ask an administrator." They can still sign in. On a computer that was upgraded from an earlier AppMageOS, limits count files saved from now on. Only administrators see this setting; when the Assistant changes it, it asks you each time.

## Passwords

An administrator can set a new password for another person. An administrator who forgot their own password can reset it on the sign-in screen with this computer's recovery key; the User Accounts guide has the details.

## Automatic login

**Settings › Login Screen** can start the computer without the sign-in screen, for one account. This works only for an account whose home folder opens without a password. The home folders of the accounts you make in **Users** open only with their password, so automatic login can't be turned on for them, and the page says so. It also needs an account that is allowed to sign in. If it is still on for an account it can't work for, the page says so and has a **Turn off** button; your other changes on the page are saved.

## Removing an account

Sign out the person first, then choose **Delete user**. They can no longer sign in, and their automatic login, drives, syncs and sign-in links end.

You choose what happens to their files, Boxes and app data:

- **Keep them** (the default). They stay on this computer and still use space. No other account can open them, not even a new one with the same name. **Settings › Storage** lists them under **Other people on this computer**, with the name, date and size. An administrator can erase them there.
- **Erase them.** Turn on **Also erase this person's files, Boxes and app data**. The button then says **Delete user and erase data**. This can't be undone. A lot of data can take a while; Storage shows it until it is gone. If erasing doesn't finish, Storage says so and an administrator can try again.

If the dialog has no such checkbox, this version of AppMageOS always keeps the data.

Some things stay in both cases: apps other people use, virtual machines, and the computer's own link to its AppMage Account. To leave that account, go to **Settings › Online Accounts**.

If something of theirs is still running, the account is not deleted. If the computer loses power while deleting, it finishes by itself at the next start, or puts the account back as it was. Only a person can choose to erase; the Assistant can't.

On the command line, `os-cfg user delete` keeps the data unless you add `--erase`. `os-cfg user kept` lists kept data. Only administrators see that list.
