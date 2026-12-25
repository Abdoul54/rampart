# syntax=docker/dockerfile:1.7@sha256:a57df69d0ea827fb7266491f2813635de6f17269be881f696fbfdf2d83dda33e
#
# Rampart's agent: connects a remote Docker host to Rampart. It dials out over
# TLS (pinned) and never listens: no EXPOSE, no published port.
#
#   docker buildx build --builder rampart-builder --platform linux/amd64,linux/arm64 \
#     --build-arg VERSION=0.8.1 -f docker/agent/Dockerfile -t docker.io/lo119/rampart-agent:0.8.1 .
#
# The context is the repository (the agent is apps/agent plus packages/tunnel),
# filtered by the root .dockerignore.
#
# Stages:
#   build    JS only, on the build machine's platform: one bundle (apps/agent/dist/agent.mjs)
#            with every dependency inlined, no native code.
#   rootfs   node (Alpine) + setpriv + the bundle, minus npm/yarn/corepack/headers.
#   runtime  rootfs flattened into one layer. Runs as 1000:1000 (dropping root at
#            start to join the Docker socket's group, see drop-privileges.sh) on a
#            read-only root filesystem; it writes only to /data (its key and state).

ARG NODE_IMAGE=node:26.15.1-alpine3.24@sha256:dd6f241b9c59c6b93629e3b597f4581a834bce342b9834a68cd6cb264abe113f

# ---------------------------------------------------------------------------
FROM --platform=$BUILDPLATFORM ${NODE_IMAGE} AS build
ENV PNPM_HOME=/pnpm CI=1 TURBO_TELEMETRY_DISABLED=1 DO_NOT_TRACK=1
ENV PATH=/pnpm:$PATH
# pnpm, pinned by version and by the registry tarball's integrity (as in the main Dockerfile).
ARG PNPM_VERSION=11.25.0
ARG PNPM_INTEGRITY=sha512-XN6SW08HX3Jetx+64YpC/+eEUkeJ8ZthxzHLhyHsKKruFg4BqNWvT+2ypCzb8wDv4j2zVrDUoXtNY+EfirfJVg==
RUN set -eu; cd /tmp; \
    npm pack --silent "pnpm@${PNPM_VERSION}" > /dev/null; \
    actual=$(node -e 'process.stdout.write("sha512-"+require("crypto").createHash("sha512").update(require("fs").readFileSync(process.argv[1])).digest("base64"))' "pnpm-${PNPM_VERSION}.tgz"); \
    [ "$actual" = "$PNPM_INTEGRITY" ] || { echo "pnpm tarball integrity mismatch: $actual" >&2; exit 1; }; \
    npm install -g --ignore-scripts --no-audit --no-fund "./pnpm-${PNPM_VERSION}.tgz"; \
    rm "pnpm-${PNPM_VERSION}.tgz"; pnpm --version
WORKDIR /src
COPY pnpm-lock.yaml pnpm-workspace.yaml ./
RUN --mount=type=cache,id=rampart-pnpm,target=/pnpm/store \
    pnpm fetch --store-dir /pnpm/store --fetch-retries 5 --fetch-timeout 300000
COPY . .
# Only the agent and what it depends on.
RUN --mount=type=cache,id=rampart-pnpm,target=/pnpm/store \
    pnpm install --offline --frozen-lockfile --store-dir /pnpm/store --filter @rampart/agent...
RUN pnpm --filter @rampart/agent build \
 && node apps/agent/dist/agent.mjs version \
 && install -D -m 0644 apps/agent/dist/agent.mjs /out/agent.mjs

# ---------------------------------------------------------------------------
# The runtime's filesystem, cleaned, then copied into one layer (below): files
# removed in a later layer would still be downloaded with the base's.
FROM ${NODE_IMAGE} AS rootfs
# Security fixes released after the base image was built: the base is pinned by
# digest, its packages are brought up to date at build time. setpriv (util-linux)
# drops root at start; BusyBox's can't. npm/npx/yarn, corepack and the C headers
# aren't needed at runtime. /data holds the agent's private key: 1000 only.
RUN apk upgrade --no-cache \
 && apk add --no-cache setpriv \
 && rm -rf /usr/local/lib/node_modules /usr/local/bin/npm /usr/local/bin/npx /usr/local/bin/corepack \
           /usr/local/bin/docker-entrypoint.sh /usr/local/include /opt/yarn* /usr/local/bin/yarn* /root/.npm \
 && mkdir -p /data \
 && chown 1000:1000 /data && chmod 700 /data
COPY --chmod=0755 docker/socket-proxy/drop-privileges.sh /usr/local/bin/drop-privileges
COPY --from=build /out/agent.mjs /app/agent.mjs
# Fail the build (per architecture) if the bundle doesn't start.
RUN node /app/agent.mjs version

# ---------------------------------------------------------------------------
FROM scratch AS runtime
ARG NODE_IMAGE
ARG VERSION=0.0.0-dev
ARG REVISION=unknown
ARG SOURCE=https://github.com/Abdoul54/rampart
ARG CREATED
COPY --from=rootfs / /

ENV PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin \
    NODE_ENV=production \
    RAMPART_AGENT_DATA=/data

LABEL rampart.self="true" \
      rampart.component="agent" \
      org.opencontainers.image.title="Rampart agent" \
      org.opencontainers.image.description="Connects a Docker host to Rampart: dials out over pinned TLS, never listens, relays only an allowlisted Docker API." \
      org.opencontainers.image.source="${SOURCE}" \
      org.opencontainers.image.url="${SOURCE}" \
      org.opencontainers.image.version="${VERSION}" \
      org.opencontainers.image.revision="${REVISION}" \
      org.opencontainers.image.created="${CREATED}" \
      org.opencontainers.image.base.name="${NODE_IMAGE}" \
      org.opencontainers.image.licenses="AGPL-3.0-only"

# No USER: the container starts as root only so drop-privileges can read the
# Docker socket's group, then node runs as 1000:1000 with that group, without
# capabilities and with no_new_privs. Node is PID 1: it handles SIGTERM itself
# (closes the tunnel, exits 0) and spawns nothing, so there's nothing to reap.
WORKDIR /app
VOLUME ["/data"]
HEALTHCHECK --interval=30s --timeout=5s --start-period=30s --retries=3 \
  CMD ["/usr/local/bin/drop-privileges", "-q", "1000:1000", "node", "/app/agent.mjs", "health"]
# nosemgrep: dockerfile.security.missing-user-entrypoint.missing-user-entrypoint -- drop-privileges switches to 1000:1000 before exec; the dogfood gate checks the running uid, groups and capabilities
ENTRYPOINT ["/usr/local/bin/drop-privileges", "1000:1000", "node", "/app/agent.mjs"]
# nosemgrep: dockerfile.security.missing-user.missing-user -- drop-privileges switches to 1000:1000 before exec; the dogfood gate checks the running uid, groups and capabilities
CMD ["run"]
