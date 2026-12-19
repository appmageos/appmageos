#!/usr/bin/env bash
set -e

echo "=== Updating Arch Linux Keyring ==="
echo "Fetching latest Arch Linux keyring..."

# Extract the filename of the latest keyring from the Arch mirror
LATEST_KEYRING=$(curl -s https://geo.mirror.pkgbuild.com/core/os/x86_64/ | grep -oE 'archlinux-keyring-[0-9]+-[0-9]+-any\.pkg\.tar\.zst' | tail -n 1)

if [ -z "$LATEST_KEYRING" ]; then
    echo "Failed to find latest keyring on mirror."
    exit 1
fi

echo "Downloading $LATEST_KEYRING..."
curl -sSL "https://geo.mirror.pkgbuild.com/core/os/x86_64/$LATEST_KEYRING" -o /tmp/keyring.pkg.tar.zst

echo "Extracting keyring..."
mkdir -p /tmp/keyring
tar -I zstd -xvf /tmp/keyring.pkg.tar.zst -C /tmp/keyring > /dev/null

echo "Populating host pacman keyring..."
sudo mkdir -p /usr/share/pacman/keyrings/
sudo cp -a /tmp/keyring/usr/share/pacman/keyrings/* /usr/share/pacman/keyrings/
sudo pacman-key --init
sudo pacman-key --populate archlinux

# Clean up
rm -rf /tmp/keyring /tmp/keyring.pkg.tar.zst

echo "=== Keyring updated successfully! ==="
