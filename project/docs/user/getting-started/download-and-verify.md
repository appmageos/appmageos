---
title: "Step 2: Download & Verify OS Images"
description: Downloading the AppMageOS disk image, checking that it's genuine, and writing it to a USB drive.
guide: user
version: 0.2.0
last_updated: 2026-12-17
maturity: implemented
---

# Download & Verify OS Images

Download the AppMageOS disk image, make sure it's genuine and complete, and
write it to a USB drive of 16 GB or more.



## Open Downloads

Get the official AppMageOS disk image from the [AppMageOS downloads page](/downloads).

AppMageOS ships as a raw disk image. Write it to a USB drive with a flashing
tool such as Balena Etcher, Rufus, `dd`, or GNOME Disks.

## Download & Verification Workflow

### Step 1: Download Image & Checksum Files

Download the compressed image and the files that let you check it:
- `AppMageOS-0.3.0-x86_64.img.xz` — the image (about 2 GB)
- `AppMageOS-0.3.0-x86_64.img.xz.sha256` — its checksum
- `AppMageOS-0.3.0-x86_64.img.xz.sig` — its signature
- `AppMageOS-download-signing-key.pem` — the AppMageOS key that made the signature

### Step 2: Verify Checksum Integrity

Run the following terminal command to verify that your download is complete and untampered — do this **before** decompressing:

```bash
sha256sum -c AppMageOS-0.3.0-x86_64.img.xz.sha256
```

Expected output:
```
AppMageOS-0.3.0-x86_64.img.xz: OK
```

### Step 2b: Check the Signature (recommended)

The checksum proves the download is complete; the signature proves it was
made by AppMageOS. You need only `openssl`, which most Linux and macOS
systems already have:

```bash
curl -sO https://os.appmage.online/artifacts/public/AppMageOS-download-signing-key.pem
openssl dgst -sha384 -verify AppMageOS-download-signing-key.pem \
  -signature AppMageOS-0.3.0-x86_64.img.xz.sig AppMageOS-0.3.0-x86_64.img.xz
```

Expected output:
```
Verified OK
```

Then check that the key really is the AppMageOS key by comparing its
fingerprint with the one shown on the [downloads page](/downloads) and in the
release notes:

```bash
openssl pkey -pubin -in AppMageOS-download-signing-key.pem -outform DER | sha256sum
```

`Verification failure` means the image was changed or damaged: delete it and
download it again. Images before 0.3 were signed with a PGP key (`.asc`
files) instead.

### Step 3: Decompress

```bash
xz -dk AppMageOS-0.3.0-x86_64.img.xz
```

This gives you `AppMageOS-0.3.0-x86_64.img` — the same decompressed file you
either write to a USB drive below, or attach directly as a virtual disk when
[running in a VM](./running-in-a-vm.md). `xz -dk` keeps the original
`.img.xz` too if you need it later.

> [!IMPORTANT]
> Writing an image to a USB drive **erases everything already on that
> drive**. Double-check you've selected the right device before starting —
> all of the tools below will overwrite it completely with no confirmation
> beyond their own device picker.

### Step 4: Write the Image to a USB Drive

Pick whichever tool matches your computer. All four produce an identical
bootable drive — use whichever you already have or find easiest.

**Balena Etcher (Windows, macOS, Linux — easiest, GUI)**

1. Download [Balena Etcher](https://etcher.balena.io/) and install it.
2. Insert a USB drive (16 GB or larger).
3. Open Etcher, click **Flash from file**, and select
   `AppMageOS-0.3.0-x86_64.img`.
4. Click **Select target** and choose your USB drive.
5. Click **Flash!** and wait for it to finish and verify.

**Rufus (Windows only, GUI)**

1. Download [Rufus](https://rufus.ie/) — no installation required, just run it.
2. Insert a USB drive (16 GB or larger).
3. Under **Device**, select your USB drive.
4. Under **Boot selection**, click **SELECT** and choose
   `AppMageOS-0.3.0-x86_64.img`.
5. Leave the partition scheme on its default (Rufus detects this correctly
   from the image). Click **START**.
6. If Rufus asks whether to write in ISO or DD Image mode, choose **DD Image
   mode** — this is a raw disk image, not an ISO filesystem.

**GNOME Disks (Linux, GUI)**

1. Insert a USB drive.
2. Open **Disks**, select the USB drive in the left sidebar.
3. Click the menu button (⋮) → **Restore Disk Image…**.
4. Select `AppMageOS-0.3.0-x86_64.img` and click **Start Restoring…**.

**`dd` (Linux, macOS — command line)**

Find your USB drive's device path first (`lsblk` on Linux, `diskutil list`
on macOS) — get this wrong and `dd` will happily overwrite the wrong disk.

```bash
sudo dd if=AppMageOS-0.3.0-x86_64.img of=/dev/sdX bs=4M status=progress conv=fsync
```

Replace `/dev/sdX` with your actual USB device (e.g. `/dev/sdb`, **not** a
partition like `/dev/sdb1`). On macOS, use `/dev/rdiskN` (the raw device) for
much faster writes, e.g. `of=/dev/rdisk4`.

Once written, boot your computer from that USB drive (usually a one-time
boot-device key like F12, Esc, or F10 at power-on — varies by manufacturer)
to reach the screen described in [First Boot](./first-boot.md).

## What's on the Image

There is a single image for every path. It starts a live AppMageOS desktop
with the installer open, and nothing is written anywhere until you choose:
keep trying it, turn the USB drive into a
[portable AppMageOS](./persistent-usb.md), or
[install it on a computer](./manual-install.md).

A separate `dev`-profile image exists for AppMageOS contributors (writable
root, development fixtures, local sync tooling) but is not part of the public
distribution — it is built from source, not downloaded.

## Related Documentation

- [Running in a Virtual Machine](./running-in-a-vm.md)
- [Install on Your Computer](./manual-install.md)

