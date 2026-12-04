# syntax=docker/dockerfile:1.7@sha256:a57df69d0ea827fb7266491f2813635de6f17269be881f696fbfdf2d83dda33e
#
# Rampart's socket proxy: tecnativa/docker-socket-proxy (HAProxy), pinned by
# digest, with its Alpine packages brought up to date at build time.
#
# Why our own tag: the proxy is the one container that mounts the Docker socket,
# and upstream images go weeks between rebuilds while busybox/openssl fixes land
# in Alpine. Rebuilding it with every Rampart release, and gating it with
# scripts/dogfood.sh like the main image, keeps it patched. Configuration is
# upstream's, unchanged (CONTAINERS=1, POST=1… in compose.yml).
#
#   docker buildx build --builder rampart-builder --platform linux/amd64,linux/arm64 \
#     --build-arg VERSION=0.1.1 -t docker.io/abdoul54/rampart-socket-proxy:0.1.1 docker/socket-proxy
ARG BASE_IMAGE=tecnativa/docker-socket-proxy:3.4@sha256:027f9fa5ee70be5836eeaa10ce889d7a83f34a8db16a7f412818b92997e0beab
FROM ${BASE_IMAGE}
ARG VERSION=0.0.0-dev
ARG REVISION=unknown
ARG SOURCE=https://github.com/Abdoul54/rampart
ARG CREATED

RUN apk upgrade --no-cache

LABEL rampart.self="true" \
      org.opencontainers.image.title="Rampart socket proxy" \
      org.opencontainers.image.description="tecnativa/docker-socket-proxy rebuilt with current Alpine security fixes, for Rampart's compose.yml." \
      org.opencontainers.image.source="${SOURCE}" \
      org.opencontainers.image.version="${VERSION}" \
      org.opencontainers.image.revision="${REVISION}" \
      org.opencontainers.image.created="${CREATED}" \
      org.opencontainers.image.base.name="docker.io/tecnativa/docker-socket-proxy:3.4" \
      org.opencontainers.image.licenses="Apache-2.0"

# compose.yml runs it as 65534 with the socket's group, read-only, /tmp and /run as tmpfs.
HEALTHCHECK --interval=30s --timeout=5s --retries=3 CMD ["wget", "-q", "-O", "/dev/null", "http://127.0.0.1:2375/_ping"]
