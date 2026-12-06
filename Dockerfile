# syntax=docker/dockerfile:1.7@sha256:a57df69d0ea827fb7266491f2813635de6f17269be881f696fbfdf2d83dda33e
#
# Rampart: one image, linux/amd64 and linux/arm64.
#
#   docker buildx build --builder rampart-builder --platform linux/amd64,linux/arm64 \
#     --build-arg VERSION=0.4.0 --build-arg REVISION=$(git rev-parse HEAD) -t docker.io/lo119/rampart:0.4.0 .
#
# Stages:
#   build    JS only, on the build machine's platform (no QEMU): the API bundle traced
#            to the files it loads (apps/api/scripts/standalone.mjs) and Next standalone.
#            The output has no platform-specific code except better-sqlite3's musl
#            prebuilds, both of which are kept.
#   trivy    the scanner pinned in scripts/trivy.lock, checksum + Sigstore signature
#            verified (cosign exists only here), for the target architecture.
#   runtime  node (Alpine) + tini + docker CLI/compose + trivy + the two app trees.
#            Runs as 1000:1000 (dropping root at start when started as root, see
#            drop-privileges.sh) on a read-only root filesystem; writes go to /tmp
#            (tmpfs) and /data (volume).

ARG NODE_IMAGE=node:26.13.1-alpine3.23@sha256:39d8c143e60e99ae98f014bebea1e72fc96d3c9bdf9504bc3a27af5c05bfa39f
ARG DOCKER_CLI_IMAGE=docker:29.10.1-cli@sha256:4e60c31615e83523afbb59773b25d055c0da9edcd5f80a4c6a6eebad49de1a25
ARG COSIGN_IMAGE=ghcr.io/sigstore/cosign/cosign:v3.1.4@sha256:0f06154836d2de34f887a5c273506d52ca43edaa1d9e53e6510fa78a48f69c2d

FROM ${DOCKER_CLI_IMAGE} AS docker-cli
FROM ${COSIGN_IMAGE} AS cosign

# ---------------------------------------------------------------------------
FROM --platform=$BUILDPLATFORM ${NODE_IMAGE} AS build
ENV PNPM_HOME=/pnpm CI=1 NEXT_TELEMETRY_DISABLED=1 TURBO_TELEMETRY_DISABLED=1 DO_NOT_TRACK=1
ENV PATH=/pnpm:$PATH
# pnpm, pinned by version and by the registry tarball's integrity (Node 26 has no corepack).
ARG PNPM_VERSION=11.25.0
ARG PNPM_INTEGRITY=sha512-XN6SW08HX3Jetx+64YpC/+eEUkeJ8ZthxzHLhyHsKKruFg4BqNWvT+2ypCzb8wDv4j2zVrDUoXtNY+EfirfJVg==
RUN set -eu; cd /tmp; \
    npm pack --silent "pnpm@${PNPM_VERSION}" > /dev/null; \
    actual=$(node -e 'process.stdout.write("sha512-"+require("crypto").createHash("sha512").update(require("fs").readFileSync(process.argv[1])).digest("base64"))' "pnpm-${PNPM_VERSION}.tgz"); \
    [ "$actual" = "$PNPM_INTEGRITY" ] || { echo "pnpm tarball integrity mismatch: $actual" >&2; exit 1; }; \
    npm install -g --ignore-scripts --no-audit --no-fund "./pnpm-${PNPM_VERSION}.tgz"; \
    rm "pnpm-${PNPM_VERSION}.tgz"; pnpm --version
WORKDIR /src
# Dependencies first (cached until the lockfile changes).
COPY pnpm-lock.yaml pnpm-workspace.yaml ./
RUN --mount=type=cache,id=rampart-pnpm,target=/pnpm/store \
    pnpm fetch --store-dir /pnpm/store --fetch-retries 5 --fetch-timeout 300000
COPY . .
RUN --mount=type=cache,id=rampart-pnpm,target=/pnpm/store \
    pnpm install --offline --frozen-lockfile --store-dir /pnpm/store
RUN pnpm exec turbo run build --filter=@rampart/api --filter=@rampart/web --concurrency=2 --ui=stream
# API: the bundle + exactly what it loads, keeping only the musl prebuilds of better-sqlite3.
RUN node apps/api/scripts/standalone.mjs /out/api \
 && find /out/api -path '*/better-sqlite3/prebuilds/*.node' ! -name 'linuxmusl-*' -delete \
 && find /out/api -name '*.map' -delete
# Web: Next standalone + its static assets and public files (not traced by Next),
# minus sharp (images.unoptimized: never loaded) so the tree has no native code.
RUN cp -a apps/web/.next/standalone /out/web \
 && cp -a apps/web/.next/static /out/web/apps/web/.next/static \
 && if [ -d apps/web/public ]; then cp -a apps/web/public /out/web/apps/web/public; fi \
 && rm -rf /out/web/node_modules/.pnpm/sharp@* /out/web/node_modules/.pnpm/@img+* \
 && find /out/web -type l ! -exec test -e {} \; -delete \
 && ! find /out/web -name '*.node' | grep . \
 && ln -s /tmp/next-cache /out/web/apps/web/.next/cache

# ---------------------------------------------------------------------------
FROM ${NODE_IMAGE} AS trivy
RUN apk add --no-cache curl
COPY --from=cosign /ko-app/cosign /usr/local/bin/cosign
WORKDIR /src
COPY scripts/install-trivy.sh scripts/trivy.lock scripts/
RUN sh scripts/install-trivy.sh --require-signature \
 && install -m 0755 .tools/trivy/*/trivy /trivy

# ---------------------------------------------------------------------------
FROM ${NODE_IMAGE} AS runtime
ARG VERSION=0.0.0-dev
ARG REVISION=unknown
ARG SOURCE=https://github.com/Abdoul54/rampart
ARG CREATED

# Security fixes released after the base image was built (busybox, openssl…):
# the base is pinned by digest, its packages are brought up to date at build time.
# tini reaps every child (Trivy, docker compose) and forwards signals to node.
# setpriv (util-linux) drops root at start (drop-privileges.sh); BusyBox's can't.
# npm/npx/yarn and the base image's entrypoint script are not needed at runtime.
RUN apk upgrade --no-cache \
 && apk add --no-cache tini=0.19.0-r3 setpriv \
 && rm -rf /usr/local/lib/node_modules /usr/local/bin/npm /usr/local/bin/npx \
           /usr/local/bin/docker-entrypoint.sh /opt/yarn* /root/.npm \
 && mkdir -p /data \
 && chown 1000:1000 /data && chmod 700 /data

COPY --chmod=0755 docker/socket-proxy/drop-privileges.sh /usr/local/bin/drop-privileges
COPY --from=docker-cli /usr/local/bin/docker /usr/local/bin/docker
COPY --from=docker-cli /usr/local/libexec/docker/cli-plugins/docker-compose /usr/local/libexec/docker/cli-plugins/docker-compose
COPY --from=trivy /trivy /usr/local/bin/trivy
COPY --from=build /out/api /app/api
COPY --from=build /out/web /app/web

# Fail the build (per architecture) if a binary or the native addon doesn't load.
RUN docker --version && docker compose version && trivy --version > /dev/null \
 && cd /app/api/apps/api && node -e "new (require('better-sqlite3'))(':memory:').prepare('select 1').get()"

ENV NODE_ENV=production \
    PORT=3000 \
    HOME=/tmp \
    DOCKER_CONFIG=/tmp/.docker \
    NEXT_TELEMETRY_DISABLED=1 \
    RAMPART_DATA_DIR=/data \
    RAMPART_WEB_SERVER=/app/web/apps/web/server.js \
    NEXT_INTERNAL_URL=http://127.0.0.1:3001 \
    DOCKER_CLI=/usr/local/bin/docker \
    TRIVY_BIN=/usr/local/bin/trivy

LABEL rampart.self="true" \
      rampart.component="app" \
      org.opencontainers.image.title="Rampart" \
      org.opencontainers.image.description="Docker management UI, secure by default. Hold the line." \
      org.opencontainers.image.source="${SOURCE}" \
      org.opencontainers.image.url="${SOURCE}" \
      org.opencontainers.image.version="${VERSION}" \
      org.opencontainers.image.revision="${REVISION}" \
      org.opencontainers.image.created="${CREATED}" \
      org.opencontainers.image.licenses="AGPL-3.0-only"

# No USER: the container starts as root only so drop-privileges can read the
# Docker socket's group (`docker run -v /var/run/docker.sock:…`), then it runs
# tini, the API and everything they spawn as 1000:1000 with that group, without
# capabilities. compose.yml sets `user: "1000:1000"` (no socket there), and
# drop-privileges then just execs tini.
WORKDIR /app/api/apps/api
VOLUME ["/data"]
# 9443: HTTPS for browsers. 3000 stays on loopback inside the container (Next, the healthcheck).
EXPOSE 9443
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD ["/usr/local/bin/drop-privileges", "-q", "1000:1000", "wget", "-q", "-O", "/dev/null", "http://127.0.0.1:3000/api/health"]
# nosemgrep: dockerfile.security.missing-user-entrypoint.missing-user-entrypoint -- drop-privileges switches to 1000:1000 before exec; the dogfood gate checks the running uid, groups and capabilities
ENTRYPOINT ["/usr/local/bin/drop-privileges", "1000:1000", "/sbin/tini", "--"]
# nosemgrep: dockerfile.security.missing-user.missing-user -- drop-privileges switches to 1000:1000 before exec; the dogfood gate checks the running uid, groups and capabilities
CMD ["node", "dist/index.mjs"]
