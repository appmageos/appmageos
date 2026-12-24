FROM docker.io/library/archlinux@sha256:a1f78e6a19f19d0f6cd9bf35ec59de31fe0bdeff6a94e968be0276ca255f14cd AS rice
SHELL ["/bin/bash", "-euo", "pipefail", "-c"]
RUN printf 'Server = https://archive.archlinux.org/repos/2026/11/30/$repo/os/$arch\n' > /etc/pacman.d/mirrorlist && \
    for attempt in 1 2 3; do pacman -Syu --disable-download-timeout --needed --noconfirm base-devel cargo-c rust openssl && break; (( attempt < 3 )) || exit 1; sleep 5; done && useradd -m -u 1000 builder
USER builder
WORKDIR /home/builder
COPY --chown=builder:builder librice.PKGBUILD PKGBUILD
COPY --chown=builder:builder 0001-rice-tcp-unref.patch 0002-rice-mixed-recv.patch ./
ENV SOURCE_DATE_EPOCH=1795037120
RUN makepkg --noconfirm && sha256sum appmage-librice-*.pkg.tar.zst
FROM docker.io/library/archlinux@sha256:a1f78e6a19f19d0f6cd9bf35ec59de31fe0bdeff6a94e968be0276ca255f14cd AS soup
SHELL ["/bin/bash", "-euo", "pipefail", "-c"]
WORKDIR /build
COPY libsoup3.PKGBUILD PKGBUILD
RUN printf 'Server = https://archive.archlinux.org/repos/2026/11/30/$repo/os/$arch\n' > /etc/pacman.d/mirrorlist && \
    source ./PKGBUILD && pacman -Syu --disable-download-timeout --needed --noconfirm base-devel "${depends[@]}" "${makedepends[@]}" "${checkdepends[@]}" && \
    useradd -m -u 1000 builder && chown -R builder:builder /build
COPY --chown=builder:builder 0001-h2-reuse.patch 0002-h2-post-test.patch ./
USER builder
ENV SOURCE_DATE_EPOCH=1795037120 MESON_TESTTHREADS=1
RUN makepkg --noconfirm && sha256sum libsoup3-3.8.1-1.1-x86_64.pkg.tar.zst
FROM docker.io/library/archlinux@sha256:a1f78e6a19f19d0f6cd9bf35ec59de31fe0bdeff6a94e968be0276ca255f14cd AS dependencies
SHELL ["/bin/bash", "-euo", "pipefail", "-c"]
WORKDIR /build
COPY PKGBUILD .
COPY --from=soup /build/libsoup3-3.8.1-1.1-x86_64.pkg.tar.zst /opt/
COPY --from=rice /home/builder/appmage-librice-0.4.3-3-x86_64.pkg.tar.zst /opt/
RUN printf 'Server = https://archive.archlinux.org/repos/2026/11/30/$repo/os/$arch\n' > /etc/pacman.d/mirrorlist && \
    pacman -U --noconfirm /opt/appmage-librice-0.4.3-3-x86_64.pkg.tar.zst && source ./PKGBUILD && for attempt in 1 2 3; do pacman -Syu --disable-download-timeout --needed --noconfirm base-devel ccache gnupg ca-certificates ttf-dejavu mesa libglvnd "${depends[@]:1}" "${makedepends[@]}" && break; (( attempt < 3 )) || exit 1; sleep 5; done && \
    echo '5d11b9c66d4e7c2e0370fe5c4455619d2ffc65883864a103a2932b74032ece26  /opt/libsoup3-3.8.1-1.1-x86_64.pkg.tar.zst' | sha256sum -c - && \
    pacman -U --noconfirm /opt/libsoup3-3.8.1-1.1-x86_64.pkg.tar.zst && \
    test "$(pacman -Q libsoup3)" = 'libsoup3 3.8.1-1.1' && \
    useradd -m -u 1000 builder && chown -R builder:builder /build
USER builder
ENV SOURCE_DATE_EPOCH=1795037120 CMAKE_BUILD_PARALLEL_LEVEL=16
COPY 0001-webkit-rice-sockets.patch 0002-webkit-rice-runloops.patch 0003-webkit-reload-expired.patch 0004-webkit-h2-scheduling.patch 0005-webkit-browser-warmup.patch 0006-webkit-turn-transport.patch 0007-webkit-turn-pairs.patch 0008-webkit-turn-policy.patch 0009-webkit-turn-close.patch 0010-webkit-turn-recv-component.patch 0011-webkit-fullscreen-button.patch 0012-webkit-styled-select.patch 0014-webkit-localstorage-checkpoints.patch 0015-webkit-msaa-canvas-only.patch 0016-webkit-tile-height.patch 0017-webkit-msaa-probe-purge.patch 0018-webkit-hidden-page-memory.patch 0019-webkit-portal-timeout.patch 0020-webkit-mediastream-player.patch 0021-webkit-portal-instance.patch 0022-webkit-portal-error.patch /opt/
COPY webkit-container.sh /usr/local/bin/webkit-container.sh
CMD ["bash","/usr/local/bin/webkit-container.sh"]
FROM dependencies AS standalone
RUN bash /usr/local/bin/webkit-container.sh
CMD ["tar","-cf","-","webkitgtk-6.0-2.54.5-1.4-x86_64.pkg.tar.zst","appmage-librice-0.4.3-3-x86_64.pkg.tar.zst","libsoup3-3.8.1-1.1-x86_64.pkg.tar.zst","CMakeCache.txt","PKGBUILD","SHA256SUMS"]
