# Pinned toolchain for the TensorFlow Lite C library. Same digest-pinned
# Arch base and Arch Linux Archive snapshot as subsystems/web-runtime/shell/Dockerfile.build,
# so the library is compiled against the glibc/libstdc++ the image ships.
FROM docker.io/library/archlinux@sha256:a1f78e6a19f19d0f6cd9bf35ec59de31fe0bdeff6a94e968be0276ca255f14cd

ARG APPMAGE_BUILDER_SOURCE_SHA256
LABEL org.appmage.builder.source-sha256=$APPMAGE_BUILDER_SOURCE_SHA256

RUN printf 'Server = https://archive.archlinux.org/repos/2026/11/30/$repo/os/$arch\n' > /etc/pacman.d/mirrorlist && \
    pacman -Syu --noconfirm gcc cmake ninja git python patch binutils && \
    pacman -Scc --noconfirm

WORKDIR /work
