#!/usr/bin/env bash
set -e

echo "Setting up AppMageOS Development Environment..."

# 1. Install Just (if missing)
if ! command -v just &> /dev/null; then
    echo "[+] Installing 'just' command runner..."
    if command -v cargo &> /dev/null; then
        cargo install just
    else
        curl --proto '=https' --tlsv1.2 -sSf https://just.systems/install.sh | bash -s -- --to /usr/local/bin
    fi
else
    echo "[✓] just is already installed."
fi

# 2. Install mkosi (if missing)
if ! command -v mkosi &> /dev/null; then
    echo "[+] Installing 'mkosi'..."
    if command -v pacman &> /dev/null; then
        sudo pacman -S --noconfirm mkosi
    elif command -v apt-get &> /dev/null; then
        sudo apt-get update && sudo apt-get install -y mkosi
    else
        echo "[!] Package manager not supported for automatic mkosi installation. Please install mkosi manually."
    fi
else
    echo "[✓] mkosi is already installed."
fi

# 3. Install Docker (if missing)
if ! command -v docker &> /dev/null; then
    echo "[+] Installing Docker..."
    curl -fsSL https://get.docker.com -o /tmp/get-docker.sh
    sudo sh /tmp/get-docker.sh
    rm /tmp/get-docker.sh
else
    echo "[✓] Docker is already installed."
fi

# 4. Ensure SilverBullet is running
echo "[+] Checking SilverBullet documentation server..."
if ! docker ps | grep -q silverbullet-appmage; then
    echo "    Starting SilverBullet..."
    # If the container exists but is stopped, start it. If it doesn't exist, run a new one.
    docker start silverbullet-appmage 2>/dev/null || docker run -d \
        --name silverbullet-appmage \
        -p 3000:3000 \
        -v "$(pwd):/space" \
        -e PUID=1000 \
        -e PGID=1000 \
        ghcr.io/silverbulletmd/silverbullet:latest
else
    echo "[✓] SilverBullet is already running on port 3000."
fi

echo "---------------------------------------------------"
echo "Dev environment setup complete! You can now run:"
echo "  just"
echo "---------------------------------------------------"
