# syntax=docker/dockerfile:1.7@sha256:a57df69d0ea827fb7266491f2813635de6f17269be881f696fbfdf2d83dda33e

ARG RUST_TOOLCHAIN=1.91.1
ARG RUST_IMAGE=rust:${RUST_TOOLCHAIN}-slim-bookworm@sha256:8514999d4786ef12efe89239e86b3d0a021b94b9d35108c8efe6c79ca7dc1a65
ARG BUILD_PROFILE=release
ARG BUILD_ARTIFACT_DIR=release
ARG RUNTIME_BASE=debian:trixie-slim@sha256:020c0d20b9880058cbe785a9db107156c3c75c2ac944a6aa7ab59f2add76a7bd

FROM ${RUST_IMAGE} AS builder
ARG BUILD_PROFILE=release
ARG BUILD_ARTIFACT_DIR=release
RUN apt-get update && apt-get install -y --no-install-recommends \
      build-essential pkg-config libssl-dev ca-certificates \
    && rm -rf /var/lib/apt/lists/*
WORKDIR /src
COPY packages/git-service/ packages/git-service/
COPY packages/runtime-agent/assets/ packages/runtime-agent/assets/
COPY packages/runtime-contracts/ packages/runtime-contracts/
COPY proto/ proto/
# Keep this step identical in both images so a local full build compiles once.
ARG GIT_SERVICE_BUILD=git-shard
RUN --mount=type=cache,target=/usr/local/cargo/registry,sharing=locked \
    --mount=type=cache,target=/usr/local/cargo/git,sharing=locked \
    case "$GIT_SERVICE_BUILD" in \
      both) set -- --bin git-edge --bin git-shard ;; \
      git-edge|git-shard) set -- --bin "$GIT_SERVICE_BUILD" ;; \
      *) echo "Invalid Git service build selection" >&2; exit 2 ;; \
    esac && \
    cargo build --profile ${BUILD_PROFILE} --manifest-path packages/git-service/Cargo.toml --locked "$@"

FROM ${RUNTIME_BASE} AS runtime
# Refresh inherited security packages even when no new dependency requests them.
ARG GZIP_MIN_VERSION=1.13-1+deb13u1
ARG PCRE2_MIN_VERSION=10.46-1~deb13u2
ARG SQLITE3_MIN_VERSION=3.46.1-7+deb13u2
ARG PERL_BASE_MIN_VERSION=5.40.1-6+deb13u1
# apt 3.0.4 fixes CVE-2026-109518; installing another package does not upgrade it.
ARG APT_MIN_VERSION=3.0.4
# zlib1g 1:1.3.dfsg+really1.3.1-1+deb13u1 fixes CVE-2026-85091 and CVE-2026-76844.
ARG ZLIB_MIN_VERSION=1:1.3.dfsg+really1.3.1-1+deb13u1
# libzstd1 1.5.7+dfsg-1+deb13u1 fixes CVE-2026-124851.
ARG ZSTD_MIN_VERSION=1.5.7+dfsg-1+deb13u1
# libc6 2.41-12+deb13u6 fixes CVE-2026-136270.
ARG GLIBC_MIN_VERSION=2.41-12+deb13u6
ARG SHADOW_MIN_VERSION=1:4.17.5-0+deb13u1
RUN apt-get update && apt-get install -y --no-install-recommends \
      apt \
      bsdutils \
      ca-certificates \
      git \
      gzip \
      libapt-pkg7.0 \
      libc-bin \
      libc6 \
      libpcre2-8-0 \
      libsqlite3-0 \
      libzstd1 \
      login \
      login.defs \
      mount \
      passwd \
      perl-base \
      util-linux \
      zlib1g \
    && test -n "${GZIP_MIN_VERSION}" && test -n "${PCRE2_MIN_VERSION}" \
    && test -n "${SQLITE3_MIN_VERSION}" && test -n "${PERL_BASE_MIN_VERSION}" \
    && test -n "${APT_MIN_VERSION}" && test -n "${ZLIB_MIN_VERSION}" \
    && test -n "${ZSTD_MIN_VERSION}" && test -n "${GLIBC_MIN_VERSION}" && test -n "${SHADOW_MIN_VERSION}" \
    && dpkg --compare-versions "$(dpkg-query -W -f='${Version}' gzip)" ge "${GZIP_MIN_VERSION}" \
    && dpkg --compare-versions "$(dpkg-query -W -f='${Version}' libpcre2-8-0)" ge "${PCRE2_MIN_VERSION}" \
    && dpkg --compare-versions "$(dpkg-query -W -f='${Version}' libsqlite3-0)" ge "${SQLITE3_MIN_VERSION}" \
    && dpkg --compare-versions "$(dpkg-query -W -f='${Version}' perl-base)" ge "${PERL_BASE_MIN_VERSION}" \
    && dpkg --compare-versions "$(dpkg-query -W -f='${Version}' apt)" ge "${APT_MIN_VERSION}" \
    && dpkg --compare-versions "$(dpkg-query -W -f='${Version}' libapt-pkg7.0)" ge "${APT_MIN_VERSION}" \
    && dpkg --compare-versions "$(dpkg-query -W -f='${Version}' zlib1g)" ge "${ZLIB_MIN_VERSION}" \
    && dpkg --compare-versions "$(dpkg-query -W -f='${Version}' libzstd1)" ge "${ZSTD_MIN_VERSION}" \
    && dpkg --compare-versions "$(dpkg-query -W -f='${Version}' libc-bin)" ge "${GLIBC_MIN_VERSION}" \
    && dpkg --compare-versions "$(dpkg-query -W -f='${Version}' libc6)" ge "${GLIBC_MIN_VERSION}" \
    && dpkg --compare-versions "$(dpkg-query -W -f='${Version}' login.defs)" ge "${SHADOW_MIN_VERSION}" \
    && dpkg --compare-versions "$(dpkg-query -W -f='${Version}' passwd)" ge "${SHADOW_MIN_VERSION}" \
    && rm -rf /var/lib/apt/lists/*
ARG BUILD_ARTIFACT_DIR=release
COPY --from=builder /src/packages/git-service/target/${BUILD_ARTIFACT_DIR}/git-shard /usr/local/bin/git-shard
ENV RUST_LOG=info,git_service=info \
    GIT_REPO_ROOT=/var/lib/instafy-git/repos
WORKDIR /var/lib/instafy-git
EXPOSE 8081
ENTRYPOINT ["/usr/local/bin/git-shard"]
