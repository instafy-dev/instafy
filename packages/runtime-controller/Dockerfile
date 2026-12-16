# syntax=docker/dockerfile:1@sha256:87999aa3d42bdc6bea60565083ee17e86d1f3339802f543c0d03998580f9cb89

FROM rust:1.88@sha256:af306cfa71d987911a781c37b59d7d67d934f49684058f96cf72079c3626bfe0 AS builder
RUN apt-get update && \
    apt-get install -y --no-install-recommends pkg-config libssl-dev ca-certificates && \
    rm -rf /var/lib/apt/lists/*
WORKDIR /app
ENV CARGO_TARGET_DIR=/app/target

# Build with sources (no root Cargo.toml; crate lives under packages/)
COPY packages/runtime-controller packages/runtime-controller
COPY packages/runtime-contracts packages/runtime-contracts
COPY packages/runtime-agent/assets/instafy packages/runtime-agent/assets/instafy
COPY proto proto
RUN --mount=type=cache,target=/usr/local/cargo/registry \
    --mount=type=cache,target=/usr/local/cargo/git \
    --mount=type=cache,target=/app/target \
    cargo build --release --bin runtime-controller --manifest-path packages/runtime-controller/Cargo.toml && \
    cp /app/target/release/runtime-controller /usr/local/bin/runtime-controller-build

FROM debian:bookworm-slim@sha256:7b140f374b289a7c2befc338f42ebe6441b7ea838a042bbd5acbfca6ec875818 AS runtime
LABEL org.opencontainers.image.source="https://github.com/instafy-dev/instafy"
# Explicitly refresh inherited PCRE2, perl-base, apt, PAM, zstd, zlib, util-linux and glibc; installing another package does not upgrade them.
ARG PCRE2_MIN_VERSION=10.42-1+deb12u1
ARG PERL_BASE_MIN_VERSION=5.36.0-7+deb12u4
# apt 2.6.2 fixes CVE-2026-109518.
ARG APT_MIN_VERSION=2.6.2
# libpam 1.5.2-6+deb12u3 fixes CVE-2025-6020.
ARG PAM_MIN_VERSION=1.5.2-6+deb12u3
# Bookworm ships libzstd1 1.5.4+dfsg2-5; 1.5.4+dfsg2-5+deb12u1 fixes CVE-2026-124851.
ARG ZSTD_MIN_VERSION=1.5.4+dfsg2-5+deb12u1
# Bookworm ships zlib1g 1:1.2.13.dfsg-1; 1:1.2.13.dfsg-1+deb12u1 fixes CVE-2026-85091.
ARG ZLIB_MIN_VERSION=1:1.2.13.dfsg-1+deb12u1
# The pinned bookworm base has util-linux 2.38.1-5+deb12u3; 2.38.1-5+deb12u4 fixes CVE-2026-53613.
ARG UTIL_LINUX_MIN_VERSION=2.38.1-5+deb12u4
# bsdutils is built from util-linux but carries epoch 1.
ARG BSDUTILS_MIN_VERSION=1:2.38.1-5+deb12u4
# The pinned bookworm base has glibc 2.36-9+deb12u14; 2.36-9+deb12u15 fixes CVE-2026-136270.
ARG GLIBC_MIN_VERSION=2.36-9+deb12u15
ARG SHADOW_MIN_VERSION=1:4.13.1+dfsg1-0+deb12u1
RUN apt-get update && apt-get install -y --no-install-recommends \
      apt \
      bsdutils \
      ca-certificates \
      libapt-pkg6.0 \
      libblkid1 \
      libc-bin \
      libc6 \
      libmount1 \
      libpam-modules \
      libpam-modules-bin \
      libpam-runtime \
      libpam0g \
      libpcre2-8-0 \
      libsmartcols1 \
      libuuid1 \
      libzstd1 \
      login \
      mount \
      passwd \
      perl-base \
      util-linux \
      util-linux-extra \
      zlib1g \
    && test -n "${PCRE2_MIN_VERSION}" && test -n "${PERL_BASE_MIN_VERSION}" \
    && test -n "${APT_MIN_VERSION}" && test -n "${PAM_MIN_VERSION}" \
    && test -n "${ZSTD_MIN_VERSION}" && test -n "${ZLIB_MIN_VERSION}" \
    && test -n "${UTIL_LINUX_MIN_VERSION}" && test -n "${BSDUTILS_MIN_VERSION}" \
    && test -n "${GLIBC_MIN_VERSION}" && test -n "${SHADOW_MIN_VERSION}" \
    && dpkg --compare-versions "$(dpkg-query -W -f='${Version}' libpcre2-8-0)" ge "${PCRE2_MIN_VERSION}" \
    && dpkg --compare-versions "$(dpkg-query -W -f='${Version}' perl-base)" ge "${PERL_BASE_MIN_VERSION}" \
    && dpkg --compare-versions "$(dpkg-query -W -f='${Version}' apt)" ge "${APT_MIN_VERSION}" \
    && dpkg --compare-versions "$(dpkg-query -W -f='${Version}' libapt-pkg6.0)" ge "${APT_MIN_VERSION}" \
    && dpkg --compare-versions "$(dpkg-query -W -f='${Version}' libpam-modules)" ge "${PAM_MIN_VERSION}" \
    && dpkg --compare-versions "$(dpkg-query -W -f='${Version}' libpam-modules-bin)" ge "${PAM_MIN_VERSION}" \
    && dpkg --compare-versions "$(dpkg-query -W -f='${Version}' libpam-runtime)" ge "${PAM_MIN_VERSION}" \
    && dpkg --compare-versions "$(dpkg-query -W -f='${Version}' libpam0g)" ge "${PAM_MIN_VERSION}" \
    && dpkg --compare-versions "$(dpkg-query -W -f='${Version}' libzstd1)" ge "${ZSTD_MIN_VERSION}" \
    && dpkg --compare-versions "$(dpkg-query -W -f='${Version}' zlib1g)" ge "${ZLIB_MIN_VERSION}" \
    && dpkg --compare-versions "$(dpkg-query -W -f='${Version}' bsdutils)" ge "${BSDUTILS_MIN_VERSION}" \
    && dpkg --compare-versions "$(dpkg-query -W -f='${Version}' libblkid1)" ge "${UTIL_LINUX_MIN_VERSION}" \
    && dpkg --compare-versions "$(dpkg-query -W -f='${Version}' libc-bin)" ge "${GLIBC_MIN_VERSION}" \
    && dpkg --compare-versions "$(dpkg-query -W -f='${Version}' libc6)" ge "${GLIBC_MIN_VERSION}" \
    && dpkg --compare-versions "$(dpkg-query -W -f='${Version}' login)" ge "${SHADOW_MIN_VERSION}" \
    && dpkg --compare-versions "$(dpkg-query -W -f='${Version}' passwd)" ge "${SHADOW_MIN_VERSION}" \
    && dpkg --compare-versions "$(dpkg-query -W -f='${Version}' libmount1)" ge "${UTIL_LINUX_MIN_VERSION}" \
    && dpkg --compare-versions "$(dpkg-query -W -f='${Version}' libsmartcols1)" ge "${UTIL_LINUX_MIN_VERSION}" \
    && dpkg --compare-versions "$(dpkg-query -W -f='${Version}' libuuid1)" ge "${UTIL_LINUX_MIN_VERSION}" \
    && dpkg --compare-versions "$(dpkg-query -W -f='${Version}' mount)" ge "${UTIL_LINUX_MIN_VERSION}" \
    && dpkg --compare-versions "$(dpkg-query -W -f='${Version}' util-linux)" ge "${UTIL_LINUX_MIN_VERSION}" \
    && dpkg --compare-versions "$(dpkg-query -W -f='${Version}' util-linux-extra)" ge "${UTIL_LINUX_MIN_VERSION}" \
    && rm -rf /var/lib/apt/lists/*
WORKDIR /srv
COPY --from=builder /usr/local/bin/runtime-controller-build /usr/local/bin/runtime-controller
EXPOSE 8788
ENTRYPOINT ["/usr/local/bin/runtime-controller"]
