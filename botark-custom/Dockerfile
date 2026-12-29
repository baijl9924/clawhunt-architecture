# syntax=docker/dockerfile:1
FROM node:22-bookworm AS builder
WORKDIR /src
ENV CSC_IDENTITY_AUTO_DISCOVERY=false

# Copy package manifests first for layer caching
COPY package.json package-lock.json electron-builder.config.cjs electron.vite.config.ts tsconfig*.json ./
RUN npm ci

COPY . .
RUN npm run dist:linux

FROM debian:12-slim AS runtime
ENV DEBIAN_FRONTEND=noninteractive
ENV LANG=C.UTF-8

RUN apt-get update && apt-get install -y --no-install-recommends \
    ca-certificates curl dbus dbus-x11 gnome-keyring libsecret-1-0 libsecret-tools \
    tigervnc-standalone-server tigervnc-common openbox novnc websockify \
    libgtk-3-0 libnotify4 libnss3 libxss1 libxtst6 xdg-utils libatspi2.0-0 \
    libuuid1 libgbm1 libasound2 libdrm2 libxkbcommon0 libxcomposite1 \
    libxdamage1 libxfixes3 libxrandr2 libpango-1.0-0 libcairo2 \
    fonts-noto-cjk fonts-noto-color-emoji procps \
  && rm -rf /var/lib/apt/lists/*

# Redirect noVNC root to autoconnect + dynamic resize
RUN printf '<!doctype html><meta http-equiv="refresh" content="0; url=vnc.html?autoconnect=1&resize=remote">' > /usr/share/novnc/index.html

RUN groupadd -g 1000 botark && useradd -m -u 1000 -g 1000 -s /bin/bash botark
COPY --from=builder /src/release/linux-unpacked /opt/botark
RUN apt-get update && apt-get install -y --no-install-recommends tigervnc-tools \
  && rm -rf /var/lib/apt/lists/*
COPY entrypoint.sh /usr/local/bin/entrypoint.sh
RUN chmod +x /usr/local/bin/entrypoint.sh \
  && mkdir -p /home/botark/.local/share/keyrings /home/botark/.local/share/pki/nssdb /home/botark/.config/botark /home/botark/shared \
  && chown -R 1000:1000 /home/botark

USER botark
WORKDIR /home/botark
EXPOSE 6080 19472
ENTRYPOINT ["/usr/local/bin/entrypoint.sh"]
