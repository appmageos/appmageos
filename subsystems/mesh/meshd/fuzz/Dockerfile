# Pinned fuzzing toolchain for appmage-meshd (P1-AC16). `cargo fuzz` needs a nightly
# compiler (-Zsanitizer) and a C++ compiler for libFuzzer, which the Arch shell builder does not
# carry. Base image by digest, nightly by date, cargo-fuzz by exact version, all --locked.
# Built and labelled by scripts/ensure-mesh-fuzz-image.sh; run by `just mesh-fuzz`.
FROM docker.io/library/rust@sha256:e8e9a26557403bec5a37ba8b0c3f57ec0992f984ade7dee820071ab418a86b85

ARG MESH_FUZZ_NIGHTLY=nightly-2026-12-01
ARG CARGO_FUZZ_VERSION=0.13.2
ARG APPMAGE_FUZZ_SOURCE_SHA256=unset

ENV MESH_FUZZ_NIGHTLY=${MESH_FUZZ_NIGHTLY} \
    CARGO_HOME=/usr/local/cargo \
    RUSTUP_HOME=/usr/local/rustup

RUN rustup toolchain install "${MESH_FUZZ_NIGHTLY}" --profile minimal \
 && cargo "+${MESH_FUZZ_NIGHTLY}" install cargo-fuzz --version "${CARGO_FUZZ_VERSION}" --locked \
 && chmod -R a+rwX "${CARGO_HOME}" "${RUSTUP_HOME}"

LABEL org.appmage.fuzz.source-sha256="${APPMAGE_FUZZ_SOURCE_SHA256}"
