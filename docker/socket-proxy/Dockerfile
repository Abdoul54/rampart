# syntax=docker/dockerfile:1.7@sha256:a57df69d0ea827fb7266491f2813635de6f17269be881f696fbfdf2d83dda33e
#
# Rampart's socket proxy: tecnativa/docker-socket-proxy (HAProxy), pinned by
# digest, with its Alpine packages brought up to date at build time.
#
# It also adds drop-privileges.sh as the entrypoint: no DOCKER_GID to look up.
#
# Why our own tag: the proxy is the one container that mounts the Docker socket,
# and upstream images go weeks between rebuilds while busybox/openssl fixes land
# in Alpine. Rebuilding it with every Rampart release, and gating it with
# scripts/dogfood.sh like the main image, keeps it patched. HAProxy's configuration
# is upstream's, unchanged (CONTAINERS=1, POST=1… in compose.yml).
#
#   docker buildx build --builder rampart-builder --platform linux/amd64,linux/arm64 \
#     --build-arg VERSION=0.5.0 -t docker.io/lo119/rampart-socket-proxy:0.5.0 docker/socket-proxy
ARG BASE_IMAGE=tecnativa/docker-socket-proxy:3.4@sha256:027f9fa5ee70be5836eeaa10ce889d7a83f34a8db16a7f412818b92997e0beab
FROM ${BASE_IMAGE}
ARG VERSION=0.0.0-dev
ARG REVISION=unknown
ARG SOURCE=https://github.com/Abdoul54/rampart
ARG CREATED

# setpriv (util-linux): drop-privileges.sh switches user and groups with it;
# BusyBox's setpriv applet can't.
RUN apk upgrade --no-cache \
 && apk add --no-cache setpriv
COPY --chmod=0755 drop-privileges.sh /usr/local/bin/drop-privileges

LABEL rampart.self="true" \
      rampart.component="socket-proxy" \
      org.opencontainers.image.title="Rampart socket proxy" \
      org.opencontainers.image.description="tecnativa/docker-socket-proxy rebuilt with current Alpine security fixes, for Rampart's compose.yml." \
      org.opencontainers.image.source="${SOURCE}" \
      org.opencontainers.image.version="${VERSION}" \
      org.opencontainers.image.revision="${REVISION}" \
      org.opencontainers.image.created="${CREATED}" \
      org.opencontainers.image.base.name="docker.io/tecnativa/docker-socket-proxy:3.4" \
      org.opencontainers.image.licenses="Apache-2.0"

# Starts as root only to read the Docker socket's group, then runs upstream's
# entrypoint (and HAProxy) as 65534 with that group, without capabilities.
# compose.yml: read-only, /tmp and /run as tmpfs, cap_drop ALL + SETUID/SETGID.
# Setting ENTRYPOINT resets the base image's CMD: repeat it.
# nosemgrep: dockerfile.security.missing-user-entrypoint.missing-user-entrypoint -- drop-privileges switches to 65534:65534 before exec; the dogfood gate checks the running uid, groups and capabilities
ENTRYPOINT ["/usr/local/bin/drop-privileges", "65534:65534", "docker-entrypoint.sh"]
# nosemgrep: dockerfile.security.missing-user.missing-user -- drop-privileges switches to 65534:65534 before exec; the dogfood gate checks the running uid, groups and capabilities
CMD ["haproxy", "-f", "/tmp/haproxy.cfg"]
HEALTHCHECK --interval=30s --timeout=5s --retries=3 CMD ["/usr/local/bin/drop-privileges", "-q", "65534:65534", "wget", "-q", "-O", "/dev/null", "http://127.0.0.1:2375/_ping"]
