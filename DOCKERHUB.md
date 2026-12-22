<!-- description: Docker management UI, secure by default: shows what is running and what is insecure. -->

# Rampart

Open-source Docker management UI focused on DevSecOps. Rampart is secure by default: it shows what is running **and** what is insecure, including posture findings, CVEs keyed by image digest, an append-only audit log, and roles per environment. *Hold the line.*

Source, documentation and issues: **[github.com/Abdoul54/rampart](https://github.com/Abdoul54/rampart)**

## Install with Docker Compose (recommended)

Rampart and a socket proxy ([`lo119/rampart-socket-proxy`](https://hub.docker.com/r/lo119/rampart-socket-proxy)): Rampart never touches the Docker socket, runs non-root on a read-only filesystem with no capabilities, and the proxy only allows the Docker API calls Rampart makes. No environment variable needed.

Save this as `compose.yml` (or `curl -fsSLO https://raw.githubusercontent.com/Abdoul54/rampart/v0.7.1/compose.yml`):

```yaml
# Rampart with its Docker socket proxy. `docker compose up -d`, then open
# https://<your-server>:9443 (the setup link is in `docker compose logs rampart`).
# Docs: https://github.com/Abdoul54/rampart#install
name: rampart

services:
  rampart:
    image: ${RAMPART_IMAGE:-docker.io/lo119/rampart:0.7}
    user: "1000:1000"
    read_only: true
    tmpfs: [/tmp]
    cap_drop: [ALL]
    security_opt: [no-new-privileges:true]
    mem_limit: 2g # image scans run Trivy in this container
    cpus: "2"
    environment:
      DOCKER_HOST: tcp://socket-proxy:2375
    ports:
      - "9443:9443"
    volumes:
      - rampart-data:/data
    networks: [default, docker-api]
    depends_on:
      socket-proxy:
        condition: service_healthy
    healthcheck:
      test: ["CMD", "wget", "-q", "-O", "/dev/null", "http://127.0.0.1:3000/api/health"]
      interval: 30s
      timeout: 5s
      retries: 3
      start_period: 20s
    labels:
      rampart.self: "true"
    restart: unless-stopped

  # The only container that touches the Docker socket. It starts as root just to
  # read the socket's group, then runs as nobody with that group and no capabilities.
  socket-proxy:
    image: ${RAMPART_PROXY_IMAGE:-docker.io/lo119/rampart-socket-proxy:0.7}
    read_only: true
    tmpfs: [/tmp, "/run:uid=65534,gid=65534"]
    cap_drop: [ALL]
    cap_add: [SETUID, SETGID] # only to drop root at start
    security_opt: [no-new-privileges:true]
    mem_limit: 64m
    cpus: "0.5"
    environment:
      # Docker API sections Rampart uses; everything else is refused.
      CONTAINERS: 1
      IMAGES: 1
      NETWORKS: 1
      VOLUMES: 1
      INFO: 1
      VERSION: 1
      EVENTS: 1
      SYSTEM: 1
      DISTRIBUTION: 1
      EXEC: 1
      POST: 1
      BUILD: 0
      SWARM: 0
      SECRETS: 0
      CONFIGS: 0
      PLUGINS: 0
      AUTH: 0
    volumes:
      - /var/run/docker.sock:/var/run/docker.sock:ro
    networks: [docker-api]
    healthcheck:
      test: ["CMD", "drop-privileges", "-q", "65534:65534", "wget", "-q", "-O", "/dev/null", "http://127.0.0.1:2375/_ping"]
      interval: 30s
      timeout: 5s
      retries: 3
    labels:
      rampart.self: "true"
    restart: unless-stopped

networks:
  docker-api:
    internal: true # only Rampart can reach the proxy

volumes:
  rampart-data:
```

```sh
docker compose up -d
docker compose logs rampart    # the setup link
```

## Quick try with docker run

```sh
docker run -d --name rampart --restart=always -p 9443:9443 -v /var/run/docker.sock:/var/run/docker.sock -v rampart_data:/data lo119/rampart:0.7
docker logs rampart    # the setup link
```

Fine for testing. Rampart drops root at start, but the Docker socket is mounted into it, so it shows a "Quick-try mode" banner and flags its own container until you switch to the compose install.

## Open https://your-server:9443

The logs print a ready-to-open link, `https://<host>:9443/setup#token=…`: open it, accept the self-signed certificate (or [add yours](https://github.com/Abdoul54/rampart#open-httpsyour-server9443)), and create the first admin. Update with `docker compose pull && docker compose up -d`, or `docker pull lo119/rampart:0.7` and recreate the container with the same command. The README covers [updates](https://github.com/Abdoul54/rampart#update) (including from 0.1, which stays on 0.1 until you change the tag), [backups](https://github.com/Abdoul54/rampart#backup-and-restore), reverse proxies and [uninstalling](https://github.com/Abdoul54/rampart#uninstall).

Hit a Docker Hub rate limit? Use the identical GHCR mirror: `ghcr.io/abdoul54/rampart:0.7` (same digests, same signatures).

**Other hosts:** run [`lo119/rampart-agent`](https://hub.docker.com/r/lo119/rampart-agent) on them. It dials out to Rampart over pinned TLS and never listens, and its read-only mode lets Rampart watch a host without being able to change it. See [Remote hosts](https://github.com/Abdoul54/rampart#remote-hosts-agent).

## Tags

| Tag | Moves? | What |
| --- | --- | --- |
| `0.7.1` | never | the release, as built at its tag |
| `0.7.1-r1`, `-r2`… | never | weekly rebuilds of the same source with current Alpine packages |
| `0.7` | yes | the newest of the above: what `compose.yml` and the quick-try command use |
| `latest` | yes | the same image as `0.7` while 0.7 is the newest release. Fine for `docker pull lo119/rampart`, not for deployments: Rampart flags containers on `latest`, and it moves on to the next minor, which can come with upgrade steps |

Images are `linux/amd64` and `linux/arm64`.

## Verify the image

Every image is signed keylessly with cosign by the release workflow, and carries SLSA provenance and SPDX SBOM attestations. With cosign v3:

```sh
cosign verify docker.io/lo119/rampart:0.7 \
  --certificate-identity-regexp '^https://github\.com/Abdoul54/rampart/\.github/workflows/release\.yml@refs/tags/v0\.7\.[0-9]+$' \
  --certificate-oidc-issuer https://token.actions.githubusercontent.com
gh attestation verify oci://docker.io/lo119/rampart:0.7 --repo Abdoul54/rampart
```

Each image also passes Rampart's own dogfood gate before it is pushed: no fixable critical or high CVE, no secrets, and no posture finding but the documented socket-proxy and agent exceptions. The quick-try command is gated too: exactly its five documented findings on Rampart itself.

## Links

- [README and documentation](https://github.com/Abdoul54/rampart#readme)
- [Releases and changelog](https://github.com/Abdoul54/rampart/releases)
- [Security policy](https://github.com/Abdoul54/rampart/blob/main/SECURITY.md) (report vulnerabilities privately)
- [GHCR mirror](https://github.com/Abdoul54/rampart/pkgs/container/rampart)

License: [AGPL-3.0-only](https://github.com/Abdoul54/rampart/blob/main/LICENSE).
