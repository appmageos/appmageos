// Use the pinned image trust store. The host supplies the kernel and Wine can fall back without ntsync.
export const wineRecipe = String.raw`FROM docker.io/library/archlinux@sha256:0324bd70c1c4b19f8fbaf4e3e288445ca85fda2b511567e8696e6c395e6c6917
RUN printf '%s\n' 'Server = https://archive.archlinux.org/repos/2026/11/30/$repo/os/$arch' > /etc/pacman.d/mirrorlist && \
    printf '\n[multilib]\nInclude = /etc/pacman.d/mirrorlist\n' >> /etc/pacman.conf && \
    pacman -Syyuu --ignore archlinux-keyring --assume-installed ntsync-autoload=1 --noconfirm --needed wine wine-mono wine-gecko winetricks vkd3d \
    lib32-mesa lib32-vulkan-icd-loader lib32-alsa-plugins lib32-gnutls lib32-libpulse lib32-fontconfig lib32-freetype2 \
    mesa vulkan-icd-loader alsa-plugins libpulse fontconfig freetype2 ttf-liberation cabextract unzip wayland && \
    find /var/cache/pacman/pkg -type f -delete && useradd -u 1000 -m box && install -d -m700 -o box -g box /home/box/runtime && wine --version
USER 1000:1000
ENV HOME=/home/box XDG_RUNTIME_DIR=/home/box/runtime
WORKDIR /home/box
CMD ["/usr/bin/sleep", "infinity"]`;
