# syntax=docker/dockerfile:1.7@sha256:a57df69d0ea827fb7266491f2813635de6f17269be881f696fbfdf2d83dda33e

## Pin Rust to keep CI build caches warm (avoid nightly churn).
ARG RUST_TOOLCHAIN=1.95.0
ARG RUST_IMAGE=rust:${RUST_TOOLCHAIN}-slim-bookworm@sha256:d7482085ff5b415f84dba5647ae71606650bdef00db7aeb69f4b3d170c3e4082
ARG RUNTIME_BASE=debian:bookworm-slim@sha256:7b140f374b289a7c2befc338f42ebe6441b7ea838a042bbd5acbfca6ec875818

## Cargo profile to build (release for production images, dev for CI speed).
ARG BUILD_PROFILE=release
ARG BUILD_ARTIFACT_DIR=release

########################
# Dependency planner
########################
FROM ${RUST_IMAGE} AS chef
ARG CARGO_CHEF_VERSION=0.1.77
RUN apt-get update && apt-get install -y --no-install-recommends \
      build-essential pkg-config libssl-dev ca-certificates \
      clang lld \
    && rm -rf /var/lib/apt/lists/*
RUN cargo install cargo-chef --version "${CARGO_CHEF_VERSION}" --locked
WORKDIR /src
COPY packages/openai-proxy-server/ packages/openai-proxy-server/
COPY codex/codex-rs/ codex/codex-rs/
WORKDIR /src/packages/openai-proxy-server
RUN cargo chef prepare --recipe-path /src/recipe.json

########################
# Dependency builder
########################
FROM ${RUST_IMAGE} AS builder-deps
ARG BUILD_PROFILE=release
RUN apt-get update && apt-get install -y --no-install-recommends \
      build-essential pkg-config libssl-dev ca-certificates \
      clang lld \
    && rm -rf /var/lib/apt/lists/*
ENV CARGO_HOME=/usr/local/cargo \
    RUSTFLAGS="-C link-arg=-fuse-ld=lld"
WORKDIR /src
COPY --from=chef /src/recipe.json recipe.json
RUN --mount=type=cache,target=/usr/local/cargo/registry \
    --mount=type=cache,target=/usr/local/cargo/git \
    --mount=type=cache,target=/src/target \
    cargo chef cook --profile ${BUILD_PROFILE} --recipe-path recipe.json --locked

########################
# Build
########################
FROM ${RUST_IMAGE} AS builder
ARG BUILD_PROFILE=release
ARG BUILD_ARTIFACT_DIR=release
RUN apt-get update && apt-get install -y --no-install-recommends \
      build-essential pkg-config libssl-dev ca-certificates \
      clang lld \
    && rm -rf /var/lib/apt/lists/*
ENV CARGO_HOME=/usr/local/cargo \
    RUSTFLAGS="-C link-arg=-fuse-ld=lld"
WORKDIR /src
COPY packages/openai-proxy-server/ packages/openai-proxy-server/
COPY codex/codex-rs/ codex/codex-rs/
RUN --mount=type=cache,target=/usr/local/cargo/registry \
    --mount=type=cache,target=/usr/local/cargo/git \
    --mount=type=cache,target=/src/target \
    cargo build --profile ${BUILD_PROFILE} --manifest-path packages/openai-proxy-server/Cargo.toml --bin proxy --locked

########################
# Runtime
########################
FROM ${RUNTIME_BASE} AS runtime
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
      curl \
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
ARG BUILD_ARTIFACT_DIR=release
COPY --from=builder /src/packages/openai-proxy-server/target/${BUILD_ARTIFACT_DIR}/proxy /usr/local/bin/openai-proxy
ENV CODEX_HOME=/root/.codex
EXPOSE 8789
ENTRYPOINT ["/usr/local/bin/openai-proxy"]
