FROM rust:1-trixie AS builder
ENV DEBIAN_FRONTEND=noninteractive
WORKDIR /workspace

FROM builder AS native-deps
RUN apt-get update && apt-get install -y --no-install-recommends \
      libwebkit2gtk-4.1-dev libayatana-appindicator3-dev \
      rpm dpkg-dev librsvg2-bin desktop-file-utils dbus-x11 xvfb xauth \
      pulseaudio pulseaudio-utils \
    && rm -rf /var/lib/apt/lists/*

FROM builder AS arm64-deps
# buildpack-deps ships native libpsl headers whose generated man page conflicts
# with the Debian arm64 package. Only the target development files are needed.
RUN dpkg --add-architecture arm64 && apt-get update && \
    apt-get remove -y libpsl-dev:amd64 && \
    apt-get install -y --no-install-recommends \
      gcc-aarch64-linux-gnu g++-aarch64-linux-gnu \
      libwebkit2gtk-4.1-dev:arm64 libayatana-appindicator3-dev:arm64 \
      dpkg-dev librsvg2-bin desktop-file-utils \
    && rm -rf /var/lib/apt/lists/* \
    && rustup target add aarch64-unknown-linux-gnu
ENV CARGO_TARGET_AARCH64_UNKNOWN_LINUX_GNU_LINKER=aarch64-linux-gnu-gcc \
    CC_aarch64_unknown_linux_gnu=aarch64-linux-gnu-gcc \
    CXX_aarch64_unknown_linux_gnu=aarch64-linux-gnu-g++ \
    PKG_CONFIG_LIBDIR_aarch64_unknown_linux_gnu=/usr/lib/aarch64-linux-gnu/pkgconfig:/usr/share/pkgconfig \
    PKG_CONFIG_ALLOW_CROSS_aarch64_unknown_linux_gnu=1

FROM node:24-trixie-slim AS node
FROM native-deps AS native
COPY --from=node /usr/local/bin/node /usr/local/bin/
COPY --from=node /usr/local/lib/node_modules/npm /usr/local/lib/node_modules/npm
# PulseAudio and GLib resolve the caller through passwd during desktop tests.
ARG BUILDER_UID=1000
ARG BUILDER_GID=1000
RUN ln -s ../lib/node_modules/npm/bin/npm-cli.js /usr/local/bin/npm \
    && (getent group "$BUILDER_GID" || groupadd --gid "$BUILDER_GID" builder) \
    && (getent passwd "$BUILDER_UID" || useradd --uid "$BUILDER_UID" --gid "$BUILDER_GID" builder)

RUN rustup component add clippy rustfmt

FROM arm64-deps AS arm64
COPY --from=node /usr/local/bin/node /usr/local/bin/
COPY --from=node /usr/local/lib/node_modules/npm /usr/local/lib/node_modules/npm
RUN ln -s ../lib/node_modules/npm/bin/npm-cli.js /usr/local/bin/npm

FROM native AS desktop-test
RUN apt-get update && apt-get install -y --no-install-recommends \
      at-spi2-core python3-pyatspi x11-utils xdotool \
    && rm -rf /var/lib/apt/lists/*
