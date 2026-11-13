FROM node:24-bookworm

# Package builders and a virtual display for isolated Electron integration tests.
RUN apt-get update && apt-get install -y --no-install-recommends \
    ca-certificates dbus-x11 fakeroot libasound2 libgbm1 libgtk-3-0 \
    libnss3 librsvg2-bin libxss1 pulseaudio pulseaudio-utils rpm xauth xvfb \
    && rm -rf /var/lib/apt/lists/*

# The mounted source remains owned by the caller; PulseAudio also needs a passwd entry.
ARG BUILDER_UID=1000
ARG BUILDER_GID=1000
RUN if ! getent group "$BUILDER_GID" >/dev/null; then groupadd --gid "$BUILDER_GID" builder; fi \
    && if ! getent passwd "$BUILDER_UID" >/dev/null; then \
      useradd --uid "$BUILDER_UID" --gid "$BUILDER_GID" --create-home builder; fi

WORKDIR /workspace
ENV npm_config_cache=/workspace/.cache/npm \
    ELECTRON_CACHE=/workspace/.cache/electron \
    ELECTRON_BUILDER_CACHE=/workspace/.cache/electron-builder

CMD ["bash"]
