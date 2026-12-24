<h1 align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="apps/web/public/brand/rampart-logo-dark.png">
    <source media="(prefers-color-scheme: light)" srcset="apps/web/public/brand/rampart-logo-light.png">
    <img alt="Rampart" src="apps/web/public/brand/rampart-logo-light.png" width="360">
  </picture>
</h1>

Open-source Docker management UI focused on DevSecOps. Secure by default: it shows what is running **and** what is insecure.

*Hold the line.*

[![CI](https://github.com/Abdoul54/rampart/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/Abdoul54/rampart/actions/workflows/ci.yml)
[![License: AGPL-3.0-only](https://img.shields.io/github/license/Abdoul54/rampart)](LICENSE)
[![Latest release](https://img.shields.io/github/v/release/Abdoul54/rampart?sort=semver)](https://github.com/Abdoul54/rampart/releases/latest)
[![Docker Hub](https://img.shields.io/docker/v/lo119/rampart?sort=semver&label=docker%20hub)](https://hub.docker.com/r/lo119/rampart)

## Install

Rampart is one image on Docker Hub ([`lo119/rampart`](https://hub.docker.com/r/lo119/rampart), `linux/amd64` and `linux/arm64`). Pick one way to run it:

- **Docker Compose (recommended):** Rampart and a socket proxy. Rampart never touches the Docker socket, runs non-root on a read-only filesystem with no capabilities, and the proxy only allows the Docker API calls Rampart makes.
- **Quick try:** one `docker run` with the Docker socket mounted. Fine for trying Rampart on your laptop or a test box. Rampart flags its own container and shows a banner until you switch.

Neither needs any environment variable. Both images are signed: [verify them](#verify-the-image) if you like.

### Install with Docker Compose (recommended)

Save this as `compose.yml` (it's the [compose.yml](compose.yml) in this repository):

```yaml
# Rampart with its Docker socket proxy. `docker compose up -d`, then open
# https://<your-server>:9443 (the setup link is in `docker compose logs rampart`).
# Docs: https://github.com/Abdoul54/rampart#install
name: rampart

services:
  rampart:
    image: ${RAMPART_IMAGE:-docker.io/lo119/rampart:0.8}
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
    image: ${RAMPART_PROXY_IMAGE:-docker.io/lo119/rampart-socket-proxy:0.8}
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

Or download it: `curl -fsSLO https://raw.githubusercontent.com/Abdoul54/rampart/v0.8.0/compose.yml`. Then:

```sh
docker compose up -d
docker compose logs rampart    # the setup link
```

Hit a Docker Hub rate limit? The GHCR mirror has the same images, digests and signatures: `export RAMPART_IMAGE=ghcr.io/abdoul54/rampart:0.8 RAMPART_PROXY_IMAGE=ghcr.io/abdoul54/rampart-socket-proxy:0.8` before `docker compose up -d`.

### Quick try with docker run

```sh
docker run -d --name rampart --restart=always -p 9443:9443 -v /var/run/docker.sock:/var/run/docker.sock -v rampart_data:/data lo119/rampart:0.8
docker logs rampart    # the setup link
```

Rampart works fully this way. It starts as root only to read the Docker socket's group, then runs as an unprivileged user with that group, no capabilities and no-new-privileges. Still, mounting the socket into a web app gives that app root on the host, and the command sets no limits and leaves the root filesystem writable. So every page shows "Quick-try mode: fine for testing. For real servers, use the compose install.", and Posture lists exactly what this setup gets wrong on Rampart's own container (RP-C002, RP-C009, RP-C010, RP-C012, RP-C018), with the same note. To switch, [back up](#backup-and-restore), then follow the compose install with the backup restored.

Want a folder instead of the `rampart_data` volume? Create it owned by 1000 first: `mkdir -p /srv/rampart && sudo chown 1000:1000 /srv/rampart`, then `-v /srv/rampart:/data`.

### Open https://your-server:9443

While no admin exists, the logs print a ready-to-open link:

```
[setup] No admin account exists yet. Open this link to create it:

    https://nas:9443/setup#token=Gq3…

[setup] If nas doesn't resolve from your browser, use this server's IP address or name instead.
[setup] The certificate is self-signed until you add yours: your browser warns once, that's expected.
```

The host is Docker's name for the server (or `localhost` on Docker Desktop), and the port is the one you published. Open the link, accept the certificate warning, and create the first admin. The token is in the part after `#`, which browsers never send to a server. It works once, changes on every restart, and stops working once the admin exists.

**HTTPS.** Rampart serves HTTPS on 9443 with a self-signed certificate it creates on first start (`/data/certs/self-signed.pem`, reused and renewed before it expires). To use yours, put `cert.pem` (with its chain) and `key.pem` in `/data/certs`, or point `RAMPART_TLS_CERT` and `RAMPART_TLS_KEY` at them. Rampart picks up a new or replaced certificate within the hour, without a restart. Session cookies are `Secure`.

**Behind a reverse proxy** (Caddy, Traefik, nginx) that terminates TLS: set `RAMPART_HTTP_PORT=8080` (plain HTTP for the proxy to call) and `TRUST_PROXY=true` (exactly one proxy in front: Rampart then reads `X-Forwarded-For`, `-Proto` and `-Host`). WebSockets must be passed through (`/ws/*`). Rampart accepts requests on whatever address it's reached on; to accept only one, set `BETTER_AUTH_URL=https://rampart.example.com`.

Everything Rampart keeps is in `/data`: the SQLite database, the generated auth secret, the certificates, stack working folders and the Trivy databases. Docker stays the source of truth for containers, images, volumes and networks.

### Remote hosts (agent)

Rampart's agent connects another Docker host to Rampart. It runs on that host next to its Docker socket and dials out to Rampart over TLS. It never listens, so the host needs no open port, only a way to reach Rampart (port 9443, or your reverse proxy).

1. In Rampart, open **Settings → Environments → Add → Agent** (or ⌘K, "Add an agent"), name the host and check the address it reaches Rampart at (Rampart suggests one). Rampart shows an env file with its address, its TLS key pin, its identity and a one-time enrollment token, and the commands below for the mode you pick. Save the file on the host as `rampart-enroll.env` (or download it).
2. On that host, enroll, then delete the file:

   ```sh
   docker run --rm --env-file rampart-enroll.env -v rampart-agent:/data lo119/rampart-agent:0.8 enroll
   rm rampart-enroll.env
   ```

3. Start the agent with [compose.agent.yml](compose.agent.yml) (full mode):

   ```sh
   curl -fsSLO https://raw.githubusercontent.com/Abdoul54/rampart/v0.8.0/compose.agent.yml
   docker compose -f compose.agent.yml up -d
   ```

   Or with `docker run` (read-only mode here; leave out `-e RAMPART_AGENT_MODE=read-only` for full mode):

   ```sh
   docker run -d --name rampart-agent --restart=unless-stopped --read-only --cap-drop ALL --cap-add SETUID --cap-add SETGID --security-opt no-new-privileges --memory 128m --cpus 0.5 -v /var/run/docker.sock:/var/run/docker.sock -v rampart-agent:/data -e RAMPART_AGENT_MODE=read-only lo119/rampart-agent:0.8
   ```

The dialog follows along: it says when the agent has enrolled, then when it connects, with its host name, version and mode. The environment turns online within seconds. `docker logs rampart-agent` (or `docker compose -f compose.agent.yml logs agent`) says what the agent is doing, and why when it can't connect.

**The enrollment token** works once and expires after an hour. Pasted into a command line, it would still land in your shell history, so the env file keeps it out of it. The token is spent in a container that's removed right away, so it never stays in the agent's own configuration either, where `docker inspect` would show it. Enrolling creates the agent's key (`/data/agent-key`, mode 600, it never leaves the host), and the `rampart-agent` volume keeps the key and the enrollment. A new token enrolls the agent again, with a new key: run step 2 with it, then restart the agent.

**Modes.** The agent enforces its mode itself, with an allow-list of Docker API calls. Rampart only shows the mode the agent reports and disables what the agent would refuse, saying why ("This agent is read-only"); if Rampart sent such a request anyway, the agent would refuse it.

- `full` (default): Rampart can manage the host's containers, images, volumes, networks and stacks, and open terminals. **That is root-equivalent control of the host**: whoever controls Rampart controls it.
- `read-only`: Rampart can list and inspect, read logs, events and stats, and export images to scan them. The agent refuses everything else (create, start, stop, exec, pull, prune, delete…), even if Rampart asks. Use it where you only need to watch.

In both modes it never relays secrets, configs, swarm, plugins, builds or registry logins, and it caps open streams, message size and request rate. It logs every request that changes something, and every refusal, to its own output, so you can audit the host without trusting Rampart: `[relay] relayed stream=7 POST "/containers/3f…/stop" status=204 ms=412`. Bodies, query strings and headers are never logged.

**Trust.** The agent pins Rampart's TLS public key (a renewed certificate keeps it) and Rampart's identity key, and Rampart pins the agent's key: on every connection each side signs the other's challenge. When you replace Rampart's certificate, Rampart sends its connected agents the new pin, signed with its identity key. An agent that was offline then logs the key Rampart now presents and waits. Check it against the pin Rampart shows for the environment, then pin it:

```sh
docker exec -u 1000:1000 rampart-agent node /app/agent.mjs repin            # shows the key Rampart presents
docker exec -u 1000:1000 rampart-agent node /app/agent.mjs repin sha256/…   # pins it, only if Rampart presents it
```

Behind a reverse proxy with a publicly trusted certificate, choose **System CAs** when adding the agent: the env file then says `RAMPART_CA=system` instead of a pin, and the identity key is still checked. The proxy must pass WebSockets through on `/ws/agent`.

**In Rampart**, the environment's row in **Settings → Environments** opens the agent's page (or ⌘K, "Agent: <name>"): its status, mode, version, host name, the address it connects from, its key fingerprint, and Rampart's current TLS pin with the repin command.

**The agent's own container** shows up in that environment's container list, marked as its agent. Stopping, restarting or killing it from Rampart disconnects the environment, and reconnecting then needs someone on that host (`docker start rampart-agent`), so Rampart asks first; removing it also takes the environment's name, typed. Both compose and the documented `docker run` name the container `rampart-agent`, so the `docker exec` and `docker start` commands here work for either.

**Busy hosts.** Rampart keeps its requests through an agent under the tunnel's limits: posture checks on an agent's host send at most 8 Docker requests at a time (50 a second), so a host with hundreds of containers is evaluated a little more slowly instead of being refused.

**Revoke and re-enroll.** Revoking an agent in Rampart (behind its name, typed) drops its key and closes its tunnel at once. The agent logs it and retries every 10 minutes, in vain, until it's enrolled again with a new token. `docker exec -u 1000:1000 rampart-agent node /app/agent.mjs status` shows what it's enrolled with and whether it's connected. Its healthcheck is healthy only while it's connected.

Run the agent with the same minor version as Rampart (`0.8`); update it like Rampart, by pulling the tag again.

### Update

[Back up](#backup-and-restore) first. The `0.8` tag follows 0.8.x patch releases and the weekly rebuilds that pick up Alpine security fixes, so updating is pulling it again:

```sh
# Docker Compose
docker compose pull && docker compose up -d

# docker run: pull, then recreate the container with the same command (the volume keeps the data)
docker pull lo119/rampart:0.8
docker rm -f rampart
docker run -d --name rampart --restart=always -p 9443:9443 -v /var/run/docker.sock:/var/run/docker.sock -v rampart_data:/data lo119/rampart:0.8
```

`docker logs rampart` (or `docker compose logs rampart`) shows `[db] schema <tag> (N of N migrations, M applied now)`. Migrations run at startup; going back to an older version after one isn't supported, restore the backup instead. Stopping is graceful: open terminals end with "Rampart is restarting", running scans go back to the queue, and the database is closed within Docker's 10-second stop timeout.

**From 0.7.** A `0.7` tag never moves to 0.8. Change both images' tags from `0.7` to `0.8` in your `compose.yml` (nothing else in it changed), or in your `docker run` command, then update as above. On agent hosts, change the tag in `compose.agent.yml` or the `docker run` command too. A migration carries the two-factor setting over: if it was required for admins, which was the default, it still is. Scripts that set `security.require_2fa_admins` through the API keep working in 0.8, and must switch to `security.require_2fa` before 0.9.

**From 0.6.** A `0.6` tag never moves to 0.7 or 0.8. Change both images' tags from `0.6` to `0.8` in your `compose.yml` (nothing else in it changed), or in your `docker run` command, then update as above. A migration adds the agent tables, and Rampart creates `/data/identity-key` on first start (the key agents pin): the backup command includes it. The notes from 0.7 apply too.

**From 0.5.** A `0.5` tag never moves to 0.6, 0.7 or 0.8. Change both images' tags from `0.5` to `0.8` in your `compose.yml` (nothing else in it changed), or in your `docker run` command, then update as above. The notes from later versions apply too.

**From 0.4.** A `0.4` tag never moves to 0.5, 0.6, 0.7 or 0.8. Change both images' tags from `0.4` to `0.8` in your `compose.yml` (nothing else in it changed), or in your `docker run` command, then update as above. A migration adds the table that keeps the output of stack operations. The notes from later versions apply too.

**From 0.3.** A `0.3` tag never moves to 0.4, 0.5, 0.6, 0.7 or 0.8. Change both images' tags from `0.3` to `0.8` in your `compose.yml` (nothing else in it changed), or in your `docker run` command, then update as above. Rampart creates `/data/secret-key` on first start (it encrypts notification credentials): the backup command includes it. Set `BETTER_AUTH_URL` if you want notifications to link back to Rampart. The notes from later versions apply too.

**From 0.2.** A `0.2` tag never moves to 0.3, 0.4, 0.5, 0.6, 0.7 or 0.8. Change both images' tags from `0.2` to `0.8` in your `compose.yml` (nothing else in it changed), or in your `docker run` command, then update as above. Every environment starts on the `baseline` policy, so deploys behave as before until you choose another in **Settings → Policies**. The notes from later versions apply too.

**From 0.1.** A `0.1` tag never moves to a later minor version: if your `compose.yml` says `:0.1`, you stay on 0.1.x until you change the tags. 0.2 changes the install, so take the new `compose.yml` above rather than editing the tag in the old one:

- Rampart now listens on **https://…:9443** (self-signed certificate) instead of http://…:3000. To keep plain HTTP on 3000 behind your proxy, set `RAMPART_HTTP_PORT=3000` and publish `3000:3000`.
- `DOCKER_GID` and the proxy's `user`/`group_add` are gone: the proxy finds the socket's group itself.
- `RAMPART_URL` is gone and `BETTER_AUTH_URL` is optional.
- Session cookies are `Secure` now: everyone signs in again once.

Keep the volume: with compose, the project name `rampart` and the `rampart-data` volume are unchanged, so `docker compose down` with the old file and `docker compose up -d` with the new one keeps all data.

### Uninstall

```sh
# Docker Compose: stop and remove the containers and network, keep the data volume
docker compose down
# docker run
docker rm -f rampart
```

That keeps `/data`. Deleting it deletes the database, the audit log, the auth secret, the secret key and the certificates, for good: back up first if you might come back. Then `docker volume rm rampart_rampart-data` (compose) or `docker volume rm rampart_data` (docker run). The images go with `docker image rm lo119/rampart:0.8 lo119/rampart-socket-proxy:0.8`.

### Backup and restore

The backup command copies the database (SQLite's online backup, safe while Rampart runs), the auth secret, the secret key (it encrypts notification credentials) and Rampart's identity key (agents check it on every connection) into `/data/backups/<UTC time>/`. All of them are secrets: keep the backup where only you can read it. Copy it off the volume: a backup that sits next to the original isn't one.

```sh
# Docker Compose
docker compose exec rampart node dist/backup.mjs
docker compose cp rampart:/data/backups/<UTC time> ./rampart-backup
# docker run
docker exec rampart drop-privileges 1000:1000 node dist/backup.mjs
docker cp rampart:/data/backups/<UTC time> ./rampart-backup
```

Keep the auth secret with the database: without it sessions end, and 2FA enrolments can't be read (every enrolled user would need `--reset-2fa`). If you set `BETTER_AUTH_SECRET` yourself, there is no secret file and you keep that value instead. Without the secret key, notification channels need their credentials entered again; the same goes for `RAMPART_SECRET_KEY` if you set it. Without the identity key, every agent must be enrolled again. Certificates, the Trivy databases and stack folders aren't backed up: Rampart creates or downloads them again, and rebuilds stack folders on the next deploy.

Restore into a stopped Rampart (with compose; for `docker run`, use `docker stop rampart` and `docker run --rm -i --user 1000:1000 -v rampart_data:/data --entrypoint sh lo119/rampart:0.8 -c '…'` with the same commands, then `docker start rampart`):

```sh
docker compose stop rampart
docker compose run --rm --no-deps -T --entrypoint sh rampart -c \
  'umask 077 && rm -f /data/rampart.db-wal /data/rampart.db-shm && cat > /data/rampart.db' < rampart-backup/rampart.db
docker compose run --rm --no-deps -T --entrypoint sh rampart -c \
  'umask 077 && cat > /data/auth-secret' < rampart-backup/auth-secret
docker compose run --rm --no-deps -T --entrypoint sh rampart -c \
  'umask 077 && cat > /data/secret-key' < rampart-backup/secret-key
docker compose run --rm --no-deps -T --entrypoint sh rampart -c \
  'umask 077 && cat > /data/identity-key' < rampart-backup/identity-key
docker compose start rampart
```

### Verify the image

Release images are built, gated, pushed and signed only by [`release.yml`](.github/workflows/release.yml), at a release tag. The same bytes go to Docker Hub and to the GHCR mirror, so an image has the same digest in both, and it is signed in both. Each image is signed keylessly with cosign (GitHub OIDC, recorded in Sigstore's public transparency log). It carries a SLSA build provenance attestation on the image index and an SPDX SBOM on each platform image. Weekly rebuilds (`-rN`) run the same workflow at the same tag, so they have the same signing identity. Each [GitHub Release](https://github.com/Abdoul54/rampart/releases) lists its digests and the exact commands.

With cosign v3, for one release, from Docker Hub or from GHCR:

```sh
for image in docker.io/lo119/rampart ghcr.io/abdoul54/rampart; do
  cosign verify "$image:0.8.0" \
    --certificate-identity https://github.com/Abdoul54/rampart/.github/workflows/release.yml@refs/tags/v0.8.0 \
    --certificate-oidc-issuer https://token.actions.githubusercontent.com
done
```

For the floating `0.8` tag (signed by whichever 0.8.x release it points to), every image:

```sh
for image in docker.io/lo119/rampart docker.io/lo119/rampart-socket-proxy docker.io/lo119/rampart-agent \
             ghcr.io/abdoul54/rampart ghcr.io/abdoul54/rampart-socket-proxy ghcr.io/abdoul54/rampart-agent; do
  cosign verify "$image:0.8" \
    --certificate-identity-regexp '^https://github\.com/Abdoul54/rampart/\.github/workflows/release\.yml@refs/tags/v0\.8\.[0-9]+$' \
    --certificate-oidc-issuer https://token.actions.githubusercontent.com
done
```

`latest` is signed the same way: verify it with `:latest` and the identity regexp `'^https://github\.com/Abdoul54/rampart/\.github/workflows/release\.yml@refs/tags/v[0-9]+\.[0-9]+\.[0-9]+$'`.

Verifying a tag checks the digest it points to right now. To be sure that what you verified is what runs, put that digest in `compose.yml` (`image: docker.io/lo119/rampart@sha256:…`).

Provenance and SBOMs, with the GitHub CLI. Attestations are stored by digest, so they cover both registries:

```sh
gh attestation verify oci://docker.io/lo119/rampart:0.8 --repo Abdoul54/rampart \
  --signer-workflow Abdoul54/rampart/.github/workflows/release.yml
docker buildx imagetools inspect docker.io/lo119/rampart:0.8   # the platform digests
gh attestation verify oci://docker.io/lo119/rampart@sha256:<platform digest> --repo Abdoul54/rampart \
  --predicate-type https://spdx.dev/Document/v2.3
```

### Image tags

| Tag | Moves? | What |
| --- | --- | --- |
| `0.8.0` | never | the release, as built at its tag |
| `0.8.0-r1`, `-r2`… | never | weekly rebuilds of that release's source with current Alpine packages, published only if a package changed and the dogfood gate passes |
| `0.8` | yes | the newest of the above for the newest 0.8.x patch: what `compose.yml` and the quick-try command use |
| `latest` | yes | the same image as `0.8` while 0.8 is the newest release; it moves on to the next minor when one ships, never back. For `docker pull` and a first look, not for deployments: Rampart's own posture flags containers on `latest` (`RP-C013`), and a new minor can come with upgrade steps |

See [CONTRIBUTING.md](CONTRIBUTING.md#releasing) for how releases and rebuilds work.

Every tag exists in both registries, with the same digest:

| Registry | Images |
| --- | --- |
| Docker Hub (primary) | [`docker.io/lo119/rampart`](https://hub.docker.com/r/lo119/rampart), [`docker.io/lo119/rampart-socket-proxy`](https://hub.docker.com/r/lo119/rampart-socket-proxy), [`docker.io/lo119/rampart-agent`](https://hub.docker.com/r/lo119/rampart-agent) |
| GHCR (mirror) | [`ghcr.io/abdoul54/rampart`](https://github.com/Abdoul54/rampart/pkgs/container/rampart), [`ghcr.io/abdoul54/rampart-socket-proxy`](https://github.com/Abdoul54/rampart/pkgs/container/rampart-socket-proxy), [`ghcr.io/abdoul54/rampart-agent`](https://github.com/Abdoul54/rampart/pkgs/container/rampart-agent) |

### Build the image

Official images come from the release workflow. To build your own:

```sh
docker buildx create --name rampart-builder --driver docker-container --bootstrap   # once
docker buildx build --builder rampart-builder --platform linux/amd64,linux/arm64 \
  --build-arg VERSION=0.8.0 --build-arg REVISION=$(git rev-parse HEAD) \
  -t <your-registry>/rampart:0.8.0 --push .
```

Base images are pinned by digest. The JavaScript is built once on the build machine's platform; only the runtime stage runs per architecture. The runtime holds Node, tini (PID 1, reaps Trivy and compose children), setpriv (the entrypoint drops root with it when started as root), the docker CLI and compose plugin, Trivy (installed from `scripts/trivy.lock` with checksum and Sigstore signature checks; cosign exists only in a build stage), the API bundle traced to the files it loads, and Next's standalone server. npm, npx and yarn are removed. The API starts Next on `127.0.0.1:3001`, restarts it with backoff if it crashes, and reports it in `/api/health` (`checks.ui`).

The socket proxy has its own image, `docker.io/lo119/rampart-socket-proxy`: [`tecnativa/docker-socket-proxy`](https://github.com/Tecnativa/docker-socket-proxy) pinned by digest and rebuilt with current Alpine fixes on every release (`docker/socket-proxy/Dockerfile`, same configuration), because upstream rebuilds lag behind busybox and openssl fixes. Build it the same way, with `docker/socket-proxy` as the context.

The agent's image, `docker.io/lo119/rampart-agent`, is built from the repository with `-f docker/agent/Dockerfile`: the same pinned Node base, flattened into one layer without npm, yarn, corepack or headers, plus setpriv and the agent bundled into one file (`apps/agent`, no `node_modules`).

`scripts/dogfood.sh` is the release gate: it builds the three images, runs `compose.yml` as shipped on a throwaway `docker:dind`, and has Rampart scan its images and evaluate its own posture through its API. It then enrolls the agent on a second `docker:dind`, runs it in full mode with `compose.agent.yml` and in read-only mode with the documented `docker run`, and has Rampart scan the agent's image through the tunnel and evaluate that host. It fails on any fixable critical or high CVE, any secret, any finding other than RP-C002 on `socket-proxy` and on the agent, an agent that doesn't refuse a change in read-only mode, or a shutdown slower than 10 seconds. A CVE that has no fixed upstream release yet can go in `scripts/dogfood-allow.json` with the exact package and file, a reason and an expiry date. The gate records it through Rampart's own risk acceptance, and fails again once it expires. `--seed-trivy-db .tools/trivy-cache` skips the ~1 GB Trivy DB download. In CI it runs on PRs that touch what ships, nightly on `main`, and in every release before anything is pushed ([dogfood.yml](.github/workflows/dogfood.yml), [release.yml](.github/workflows/release.yml)).

## Requirements (development)

- Node.js 26 LTS (pinned in `.nvmrc`; `nvm use`)
- pnpm 11 (`npm i -g pnpm@11.25.0`: Node 26 no longer ships corepack)
- For stacks: the docker CLI with the compose plugin (`docker compose version`)
- For image scanning: Trivy, installed pinned and verified with `scripts/install-trivy.sh` (see [Scanner](#scanner))

## Develop

```sh
pnpm install
pnpm dev
```

- UI (with hot reload): http://localhost:3001. Next forwards `/api/*` to the API.
- API: http://localhost:3000. In production the API owns the public port (HTTPS on 9443) and proxies the UI to Next; 3000 stays on loopback for Next and the healthcheck.

The API creates its SQLite database in `apps/api/data/` and applies migrations on startup. See `apps/api/.env.example` for configuration.

### First run

While no user exists, the API prints a one-time **setup token** to its logs:

```
[setup] No admin account exists yet. Open this link to create it:

    http://localhost:3000/setup#token=<token>
```

In dev, open http://localhost:3001/setup#token=<token> (Next's port) or paste the token there to create the first admin. The token changes on every restart, and `/setup` closes for good once the admin exists. Public sign-up is disabled.

### Environments

An environment is a Docker Engine Rampart connects to. On first run (while no admin exists), Rampart creates `local` automatically if Docker answers at `DOCKER_HOST` or `/var/run/docker.sock`. Admins add, edit and delete environments under **Settings → Environments**. Deleting one only removes Rampart's record and any roles scoped to it; nothing on the Docker host changes.

- **Supported endpoints:** `unix:///path/to/docker.sock` (or `/path/to/docker.sock`) and `tcp://host:port`. Plain TCP has no authentication, so only use it for a socket proxy on a private network. For another host, use the [agent](#remote-hosts-agent): it dials out to Rampart over TLS, so nothing on that host listens.
- **Health checks:** every 30 seconds (ping, version and info), each bounded by a 5-second timeout. Host details are kept in memory, never in the database.
- **Socket proxy:** with `tecnativa/docker-socket-proxy`, this step needs `INFO=1` and `VERSION=1` (ping is always allowed).
- **Permissions:** `environments:read` covers all roles, scoped per environment. `environments:manage` is for global admins only. Raw endpoints and raw connection errors are only returned to admins.

### Containers

Listed live from Docker and never stored. Open them from **Containers** in the sidebar or with ⌘K / Ctrl+K.

- **Permissions** (checked per environment): `containers:read` covers all roles, `containers:operate` (start, stop, restart, kill) is for operator and admin, and `containers:manage` (remove, reveal a secret) is for admin. Every action is audited with the container's name and image.
- **Secrets:** environment variables, labels and command arguments that look like secrets are masked for everyone, in every view including raw inspect. That covers PASSWORD, SECRET, TOKEN, KEY, CREDENTIAL, AUTH, DSN and SALT names, passwords inside URLs, and `Password=…;` connection strings. Admins can reveal a single value; each reveal is audited (the variable name only) and served with `Cache-Control: no-store`.
- **Remove** requires typing the container's name. "Remove volumes" only deletes the container's anonymous volumes; named volumes are never touched.
- **Kill** ends a container without letting it save its work, so it asks once first.
- **Rampart's own container** (label `rampart.self=true`, or detected by its container ID) can't be stopped, restarted, killed or removed without an explicit confirmation that sends `force`.
- **Stats:** the list shows CPU and memory from one shared sample per environment, refreshed every 10 seconds with at most 8 concurrent Docker calls. CPU appears from the second sample.

**Keyboard:** ⌘K / Ctrl+K opens the command palette. In a list, `j`/`k` move, `Enter` opens, `/` focuses search and `Esc` clears it. The names are links, so Ctrl+click or the middle button opens one in a new tab. To select rows, see below.

### Acting on several items at once

Containers, images, volumes, networks, posture findings and users can be selected in their lists: with the checkboxes, `Shift` + click for a range, `x` for the row under the cursor (`Shift` + `x` for a range), and ⌘A / Ctrl+A for every row the current filters show. `Esc` clears the selection, and a filter drops the rows it hides. On a phone, **Select** turns on a select mode where tapping a row picks it. The actions are in the bar at the bottom of the list: `b` jumps to them, and `Esc` goes back to the rows.

| List | Actions | Needs |
| --- | --- | --- |
| Containers | start, stop, restart | operator or admin |
| Containers | remove | admin |
| Images, volumes, networks | remove | admin |
| Posture findings | accept the risk, with one reason and one expiry for all | admin |
| Users | disable | global admin |

- **What happens to what:** before anything but a start, a dialog lists every name, and separately what will be left alone and why. Removing takes the word `remove`, disabling users the word `disable`. The API asks for the word too.
- **Left alone, always:** Rampart's own containers, image, volumes and networks, and an environment's own agent. Do those one at a time, with their own confirmation. Also left alone: what is in use (images, volumes, networks), what is already in the state asked for, and an item whose name changed since you selected it. Running containers, images with several tags and images used by stopped containers need **Force**.
- **In the background:** actions on containers, images, volumes and networks run four at a time, one bulk action per environment at a time, up to 500 items. The Activity pill follows them from page to page. The user's permission is checked again before each item, so losing a role in the middle stops the rest.
- **Results:** one failure doesn't stop the others. If anything was skipped or failed, the message says how many ("Started 6 of 8 containers") and **View results** gives the reason for each. Results are kept in memory, for the latest bulk action of each environment.
- **Audit:** the request (`containers.bulk_stop`), one row per item under the usual action (`containers.stop`, with the bulk action's id in `bulk`), and a summary with the counts (`containers.bulk_stop_finished`). Findings and users are done within the request, so its row (`posture.bulk_accept`, `users.bulk_disable`) is the summary. If Rampart stops in the middle, the summary is written as `interrupted` at the next start.

### Audit log

**Security → Audit log** (admins) lists every recorded action, newest first. You can filter by actor, action prefix (e.g. `containers.`), target, environment, outcome (success, denied, error) and date, and the filters live in the URL. Export to CSV or JSON uses the same filters, is capped at 50,000 rows and is itself audited. Containers have an **Activity** tab that matches by container id or name, so history survives compose recreates.

**Tamper evidence.** Every entry is hash-chained: `hash = SHA-256(canonical JSON of the row + prev_hash)`. The first row links to a fixed genesis value, and writes are serialized in one transaction so the chain can't fork (`prev_hash` is also unique). **Verify integrity** (or ⌘K → "Verify audit integrity", or `POST /api/audit/verify`) walks the chain and reports the first broken entry. On top of that, the database rejects UPDATE and DELETE with triggers.

What the chain **does** detect:
- any edit to a stored entry
- deletion of an entry in the middle of the log

What it **does not** detect, on its own:
- **Deletion of the newest entries.** The remaining chain still verifies. Verify shows the chain head (entry number + hash); note it somewhere outside Rampart and compare later.
- **A full rewrite by someone who can edit the database file.** No secret is involved, so they can recompute every hash.

Anchoring the chain head outside Rampart (syslog, webhook) closes both gaps and is planned for Phase 2.

**Retention:** none yet. Everything is kept. A retention setting is planned for Phase 2.

### Logs and terminal

Containers have **Logs** and **Terminal** tabs (also ⌘K → "Logs: <name>", "Terminal: <name>"). Both run over WebSockets under `/ws/*`.

- **Permissions** (per environment): `containers:logs` is for operator and admin, not viewers, because logs often contain secrets. `containers:exec` is admin only. Tabs you can't use are hidden.
- **Logs:** the last 500 lines, then live, with stdout/stderr tagged (stderr is tinted). The browser keeps at most 10,000 lines. If it falls behind, the server drops lines and shows "skipped N lines" instead of buffering without limit. You can pause, search (`/`), toggle follow (`f`), filter by stream, and turn on timestamps or line wrapping. **Download** uses the same filters, is capped at 100,000 lines / 20 MB, and is audited (`logs.downloaded`). Opening a stream is audited once with its options (`logs.opened`).
- **Terminal:** pick `sh` (default), `bash` or `ash`, and optionally a user (otherwise the container's default user). Nothing connects until you click **Connect**. A banner warns when the container is privileged or the shell runs as root. Keystrokes and output are **never recorded**; the audit log has `exec.started` (shell, user) and `exec.ended` (duration, exit reason). Session recording is a planned Phase 2 setting.
- **Limits:** a terminal closes after 15 minutes without input and after 1 hour in any case, with a warning a minute (or five) before. Each user can have 10 log streams and 3 terminals open; connection attempts are rate-limited.
- **Nothing lingers.** Docker keeps an exec's processes running when its connection drops, so when a terminal ends for any reason, Rampart runs a cleanup in the container that kills the shell's process session and every process carrying the session's marker variable, including ones started with `setsid` or `nohup`. It runs as root first, then as the session's user when that isn't root (root can't see other users' environment without `CAP_SYS_PTRACE`). If the API restarts mid-session, it finds `exec.started` entries without an `exec.ended` at startup, cleans up only those containers, and records `exec.ended` with reason `api_restart`. Zombie entries can remain in containers whose PID 1 doesn't reap children (e.g. `sleep infinity`); those hold no resources.
- **Rampart's own container** can never be exec'd into, with or without `force`: it holds the Docker socket, which is root on the host.
- **Security:** the session cookie is checked on upgrade, and so is the `Origin` header (against `BETTER_AUTH_URL` and `BETTER_AUTH_TRUSTED_ORIGINS`), which blocks cross-site WebSocket hijacking. Open sockets are closed when you sign out, your session is revoked, or your role changes, and access is re-checked every 30 seconds.
- **Dev:** the web app connects to the API's port directly (`ws://<host>:3000`, from `PORT_API`). In production it's same-origin.

### Stacks

Stacks are compose projects that Rampart manages (sidebar → Stacks, `n` for a new one, ⌘K → "Stack: <name>" or "Deploy <name>"). Rampart stores the compose file and an optional `.env`. What's running comes live from Docker, matched on the `com.docker.compose.project` label.

- **Permissions** (per environment):
  - `stacks:read` (everyone) sees the list, status and services.
  - `stacks:operate` (operator, admin) can read the compose file and run **Redeploy**, **Pull images**, **Stop** and **Start**. Redeploy only re-runs a file an admin already deployed.
  - `stacks:manage` (admin) can create and edit stacks, **Deploy** changes, **Bring down** and **Delete**.
  - Viewers never receive the compose file, because compose files often contain secrets.
- **`.env` is write-only.** The API returns only the variable names. You can replace or remove the file but never read it back. Compose reports errors after interpolation ("invalid containerPort: <value>"), so validation errors and operation output are scrubbed before they leave the server: values whose name looks secret, or that carry an inline secret such as a URL password, are masked, the same way container env is. The `.env` is stored in SQLite for now; encrypted storage is planned with Phase 2 secrets.
- **Images only.** `build:` is rejected, along with anything compose would read from Rampart's own filesystem: `include`, `extends.file`, `env_file` (except `.env`), `secrets`/`configs` with `file:`, `label_file`, `provider` and `use_api_socket`. A top-level `name:` must match the stack. Relative bind mounts resolve inside the stack's folder, `<data dir>/stacks/<id>` (mode 700, files 600).
- **Validation:** Rampart first runs its own checks, then `docker compose config --quiet`. Errors appear inline in the editor with their line numbers.
- **Operations** run in the background, one at a time per stack. Their output streams to the **Output** tab, and the last 2,000 lines are kept in memory only, never on disk or in the audit log. The audit log records the request (for example `stacks.deploy`) and `stacks.job_finished` with its status, exit code and duration. Operations still running when the API stops are recorded as `interrupted` at the next start.
- **Bring down** removes containers and networks and keeps volumes, unless you tick "Also delete its volumes". It requires typing the stack's name. **Delete** is only possible once the stack has no containers.
- **Rampart's own stack:** deploy, redeploy, stop and down need a typed confirmation (`force`).
- **Not managed by Rampart:** compose projects started elsewhere are listed read-only. You can't create a stack with the same name, and there's no adopt.
- **Runtime:** Rampart runs the `docker compose` CLI (`DOCKER_CLI`, default `docker`; it needs the compose plugin) without a shell. It passes `DOCKER_HOST` for the environment and a minimal environment (`PATH`, `HOME`, `DOCKER_CONFIG`, `TMPDIR`, `LANG`), so a compose file can't interpolate Rampart's own secrets. The production image must ship the docker CLI and the compose plugin. Without them, stacks can still be edited but not deployed.

### Images, volumes and networks

Under **Resources** in the sidebar (⌘K → "Pull image…", "Prune images/volumes/networks…", or type a name to jump to it). Everything is read live from Docker. Lists are grouped as in use, unused and dangling/anonymous/built-in, and a detail page shows which containers use each one.

- **Permissions** (per environment): `resources:read` (everyone) sees the lists and details. `images:pull` is for operator and admin. `resources:manage` (admin) can remove and prune.
- **Pull** (`p` on the Images page) runs in the background, one at a time per image reference, and streams condensed progress (milestones and a throttled download summary). A reference without a tag pulls `:latest`, and the dialog says so. The output is kept in memory only. The audit log records `images.pull` (the request) and `images.pull_finished` (status, digest, duration). Pulls still running when the API stops are recorded as `interrupted` at the next start.
- **Registries:** the Docker daemon does the pull, so it needs network access to the registry. Rampart doesn't store registry credentials yet, so private images fail with an explanatory message.
- **Remove** requires typing the name. An image with several tags, or one used by stopped containers, needs **Force**. Volumes and networks that a container uses can't be removed, nor can Docker's built-in networks (`bridge`, `host`, `none`, …).
- **Prune** first shows exactly what will be deleted and requires typing the **environment's name**.
  - Images: dangling only (default) or all unused. This uses Docker's own prune. The size is an upper bound, because layers can be shared.
  - Volumes: unused **anonymous** volumes by default. Unused named volumes are only included if you tick the box, because databases usually live in them.
  - Networks: unused custom networks.
  - Volumes and networks are removed one by one from the previewed list (not with Docker's prune, which on older engines also deletes named volumes). Anything that changed in the meantime is skipped and reported.
  - The audit row (`images.prune`, `volumes.prune`, `networks.prune`) lists what was deleted and skipped, and the space reclaimed.
- **Rampart's own image, volumes and networks** (those of the container labelled `rampart.self=true`, or detected by its container ID) can never be removed, even with force, and they are never included in a prune.
- **Volume sizes** are computed on demand (**Show sizes**), because Docker has to walk every volume. The call times out after 20 seconds and its result is cached for 60 seconds.
- **Secrets:** image environment variables and labels, history commands, and volume/network driver options that look like secrets are masked. A volume's host path is only shown to admins.
- **Socket proxy:** these pages need `IMAGES=1`, `VOLUMES=1` and `NETWORKS=1`. Pull, remove and prune also need `POST=1`, and volume sizes need `SYSTEM=1` (for `/system/df`).

### Posture

**Security → Posture** in the sidebar (the badge counts open findings; ⌘K → "Posture", "Re-evaluate now", or type a rule id such as `RP-C001`). Rampart checks every container against the rules in `packages/policy`. That package is pure: it takes container inspect JSON or a parsed compose file and returns findings, with no Docker or database access.

| Rule | What it flags | Severity |
| --- | --- | --- |
| `RP-C001` | Privileged container | critical |
| `RP-C002` | Docker socket mounted | critical |
| `RP-C003` | Host network | high |
| `RP-C004` | Host PID namespace | high |
| `RP-C005` | Host IPC namespace | medium |
| `RP-C006` | Dangerous capability added (`SYS_ADMIN`, `NET_ADMIN`, `SYS_PTRACE`, `ALL`, …) | high |
| `RP-C007` | Any other capability beyond Docker's defaults | low |
| `RP-C008` | Runs as root | medium |
| `RP-C009` | No memory limit | medium |
| `RP-C010` | No CPU limit | low |
| `RP-C011` | No healthcheck | low |
| `RP-C012` | Writable root filesystem | low |
| `RP-C013` | Image tag `latest` or no tag | medium |
| `RP-C014` | Secret-looking env var (`*_PASSWORD`, `*_SECRET`, `*_TOKEN`, `*_KEY`, …) | see below |
| `RP-C015` | Sensitive host path mounted (`/`, `/etc`, `/root`, `/proc`, `/sys`, `/var/run`, `/boot`, `/dev`) | high |
| `RP-C016` | Seccomp or AppArmor unconfined | high |
| `RP-C017` | Database port (5432, 3306, 6379, 27017, 9200, 5984, 11211, 1433) published on all interfaces | medium |
| `RP-C018` | `no-new-privileges` not set | low |

- **RP-C014** is graded so it isn't noisy. In a compose file it is **high** when the value is written literally in the YAML, and **low** when it comes from `.env` or `${…}` interpolation (still visible in `docker inspect`; use Docker secrets or a `*_FILE` variable). Containers without compose labels get **medium**. Compose-managed containers are judged from their compose file, so only stacks managed by Rampart get this rule at runtime.
- **When:** each online environment is evaluated 3 seconds after the API starts, then every 5 minutes, and on Docker `create`, `start`, `update`, `destroy` and `rename` events (debounced: 2 seconds of quiet, at most 10 seconds). **Re-evaluate** is open to every role, limited to once per 10 seconds per environment, and audited.
- **Identity:** a finding is environment + rule + subject. The subject is `project/service` for compose containers and the container name otherwise, never the container ID, so recreating a container keeps its findings and acceptances.
- **Problems in an image** (the [scanner's rules](#scanner), `RP-I001` to `RP-I004`) are listed and counted **once per image**, however many services use it: one row with the image's name and "5 services", on Posture, the overview, the header, ⌘K and in notifications. Open the row for the services and containers, each with its own status, acceptance and history. Accept the risk for one of them, or for all that are open: one reason, one audit entry each. A service that starts using the image later shows as open. The score doesn't change with this: every service using the image loses its points.
- **Lifecycle:**
  - **Open → Fixed** when the rule stops matching.
  - **Open → Removed** when the subject has no container any more. Removed findings never count as fixed.
  - Either one reopens if the rule matches again. History is kept.
  - **Accept risk** needs an admin, a reason (at least 10 characters) and an expiry (default 90 days, at most 365). An expired acceptance reopens automatically.
  - **Accepting a secret in an image** (`RP-I004`) covers the secrets found at that time, by file path and rule ID (never the value, which Rampart doesn't keep). When a later image has a new or a different one, the finding opens again, a block policy stops the deploy again, and the history names the secret. An acceptance from before 0.8.1 covers the secrets the finding showed at the upgrade.
  - Automatic transitions are written as one `posture.transitions` audit row per evaluation, by the system actor ("Rampart"), capped at 200 entries plus a count. `posture.accept` and `posture.revoke` get their own rows.
- **Score:** each container or compose service starts at 100 and loses 25 per critical, 10 per high, 4 per medium and 1 per low open finding, with a floor of 0. Accepted, fixed and removed findings don't count. A stack's score counts all its services' findings together. The environment score is the **average** of its subjects, and while any critical finding is open its grade can't be better than **D**. Grades: A ≥ 90, B ≥ 80, C ≥ 70, D ≥ 60, F below 60. The UI explains this under "How is this calculated?".
- **Where:** the Posture page (filters for severity, status, rule and stack; click a row for evidence, remediation with a compose snippet, affected containers, history and Accept risk), a **Findings** tab on containers and stacks, and the score and top 4 findings on the Overview.
- **Pre-deploy check:** Deploy and Redeploy run the compose rules on the stored file first, with its `.env`, then the stack's [policy](#policies). Images that are already on the host are inspected (never pulled) to judge their user and healthcheck. If anything blocks or warns, a dialog lists it, and deploying sends the count you saw. The API refuses a deploy whose acknowledged count doesn't match the current check, and the `stacks.deploy` audit row records `acknowledgedFindings`. **Check compose** in the editor runs the same rules on an unsaved draft and says what the policy would do.
- **Permissions:** `posture:read` for every role, `posture:accept` (accept, extend, revoke) for admins.
- **Rampart's own containers** are labelled `rampart.self=true` (and `rampart.component=app` or `socket-proxy`). `RP-C002` on the socket proxy is a **documented exception**: the panel explains why and prefills the reason, but an admin still has to accept it for it to stop counting against the score. Once Rampart has [verified](#policies) that the container really is its own proxy, policies treat it as exempt. The repository's [compose.yml](compose.yml) passes every other rule, and a test enforces this. In [quick-try mode](#quick-try-with-docker-run), the findings that command produces on Rampart itself (`RP-C002`, `RP-C009`, `RP-C010`, `RP-C012`, `RP-C018`) carry the note "Quick-try mode: fine for testing. For real servers, use the compose install." and a link to it.
- **Runs as root (`RP-C008`)** judges the user a running container's main process actually runs as (`docker top`), so images that start as root and switch user before their workload runs (Rampart's own, gosu-style database images) pass. When that can't be seen (stopped container, user-namespace remapping, a root answer in the first 10 seconds), the configured user decides.
- **Limitations:** the daemon-wide `no-new-privileges` setting and user-namespace remapping aren't visible per container, so `RP-C018` doesn't account for it, and `RP-C008` falls back to the configured user under remapping. Findings and their history live in SQLite; containers themselves are always read live from Docker.

### Policies

**Settings → Policies** in the sidebar (⌘K → "Policies", "Import policy YAML"). A policy decides what a deploy may ship, and which running containers are flagged.

- **Built-in policies**, read-only (they change only with a Rampart release; duplicate one to make your own):
  - `baseline` (warn): reports every finding and blocks nothing. Every environment starts with it, including environments that existed before 0.3, so upgrading changes nothing.
  - `strict` (block): blocks critical and high findings. Images not scanned yet produce a warning.
- **Custom policies** (admins with a global grant) set:
  - the mode (`warn` reports, `block` stops deploys);
  - the severities that block (everything else warns);
  - a per-rule action (`block`, `warn` or `off`), which wins over the severity;
  - what to do with images not scanned yet (`allow`, `warn` or `block`).
- **Where a policy applies:** one per environment, and a stack can choose its own on its page. A deleted or missing policy counts as `strict`.
- **A weaker policy needs a reason.** If any rule at any severity would go from block to warn or off, or unscanned images get looser, the change needs a typed reason (at least 20 characters):
  - for an environment, the reason goes into the `policies.assign` audit row;
  - for a stack, it is also recorded as an override and shown as a banner on the stack until the stack follows a policy at least as strict. The reason only holds while both policies stay unchanged. If either one changes, the environment's policy applies again until an admin gives a new reason.
- **The gate.** Deploy and Redeploy apply the stack's policy to the compose findings and, for images already on the host, to the image rules from the scan of their digest. The gate never pulls or scans: an image that isn't on the host or has no scan counts as *unscanned*. In block mode, anything blocking stops the deploy with `409 policy_blocked`, and the dialog lists each item with how to fix it. You can then:
  - **fix it** and deploy again;
  - **accept the risk** (`posture:accept`) from the dialog. This creates an accepted finding on `stack/service` that counts before and after the deploy and expires like any other;
  - **override** (break-glass, admins with `policies:override`). You type a reason of at least 20 characters, and the override must name exactly the blocking items you were shown: if the gate changed in the meantime, it is refused and the dialog shows the new list. The override is recorded in the `stacks.deploy` audit row and in an append-only table, and it shows on the stack and in the stacks list until a deploy passes the policy.
  
  Operators are told to ask an admin. **Accepted findings never block**, and accepted CVEs don't count toward the image rules.
- **Running containers** that violate a block policy (their stack's, or the environment's) are flagged "blocks under *policy*" on Posture, the Overview and the finding panel, and counted there. **They are never stopped or restarted.**
- **Dry run:** before you switch, the environment dialog shows what would be blocked right now. It covers every managed stack as if it were deployed now, plus the running containers that would be flagged, judged as if the policy were in block mode. The policy editor runs the same check on an unsaved draft. It only reads, and it is audited as `policies.dry_run`.
- **Policies as code:** **Export YAML** and **Import YAML** use the `rampart/v1` format below, and the CI gate (`rampart deploy --policy`, Phase 2) will read the same file through the same package (`packages/policy`). Validation is strict: unknown keys and rule ids, YAML anchors and aliases, and duplicate keys are refused, and files are limited to 64 KiB.

  ```yaml
  apiVersion: rampart/v1
  kind: Policy
  name: strict-plus
  description: Strict, and no unpinned tags.
  mode: block
  block:
    severities:
      - critical
      - high
  rules:
    RP-C011: off
    RP-C013: block
  images:
    unscanned: warn
  ```

- **Rampart's own socket proxy.** Its `RP-C002` (Docker socket mounted) is exempt, so it never blocks or gets flagged, but only once Rampart has verified that the container is its proxy. All of these must hold:
  - the labels `rampart.self=true` and `rampart.component=socket-proxy`;
  - the image was pulled from `docker.io/lo119/rampart-socket-proxy` or `ghcr.io/abdoul54/rampart-socket-proxy` (a registry digest; a local tag doesn't count);
  - no published ports;
  - Rampart reaches Docker through it (`DOCKER_HOST` resolves to that container on a network they share).

  Labels or a service name alone never exempt anything, and an unverified claim is logged. Quick-try findings are never exempt, so `strict` flags `RP-C002` on Rampart in quick-try mode. Compose files checked before deploy get no exceptions.
- **Permissions:** `policies:read` for everyone, `policies:manage` (create, edit, import, delete) for admins with a global grant, and `policies:assign` and `policies:override` for admins of the environment.
- **Audit:** `policies.create`, `policies.import`, `policies.update`, `policies.delete`, `policies.assign`, `policies.dry_run`, `stacks.policy`, `posture.accept` (with `planned: true` when accepted from the gate), and `stacks.deploy` / `stacks.redeploy` with the gate's result and any override.

### Scanner

**Security → Vulnerabilities** in the sidebar (the badge counts critical CVEs; ⌘K → "Vulnerabilities", "Scan image…", or type a CVE/GHSA id to jump to an image that has it). Images are scanned with [Trivy](https://github.com/aquasecurity/trivy) for vulnerabilities and secrets.

- **Install (dev):** `scripts/install-trivy.sh` downloads the version pinned in [scripts/trivy.lock](scripts/trivy.lock) into `.tools/trivy/<version>/`, checks its SHA-256 against the lock (and aborts on a mismatch), and verifies the Sigstore signature with `cosign` or the `sigstore` CLI when one is installed (`--require-signature` makes that mandatory). The API uses that binary when present, else `trivy` on `PATH`, or `TRIVY_BIN`. A test keeps the code's expected version and the lock in sync. The Docker image will install Trivy the same way.
- **Updating Trivy:** a scanner is a supply-chain target (Trivy's own release pipeline shipped a malicious v0.69.4 in March 2026, validly signed). Only move to a release that is at least **two weeks old** with no open security advisory, and update the version, all four checksums and the certificate identity in the lock together, from Aqua's `checksums.txt` verified with its Sigstore bundle.
- **How a scan runs:** Rampart exports the image from the environment's Docker (`GET /images/{id}/get`) to `<data dir>/tmp/scan-*/image.tar` (mode 600, checked for free space first), runs `trivy image --input` on it at lower CPU priority without a shell and with a minimal environment (Trivy never sees the Docker socket or Rampart's secrets), and deletes the directory afterwards, also after a failure, a timeout or a crash (leftovers are swept at startup). Trivy's layer cache stays in memory, so secret matches never land on disk. Scans never update the vulnerability DB themselves.
- **Keyed by image ID** (the config digest, `sha256:…`), with the registry digests recorded. The same image in two environments is scanned once. An image is not scanned again on the same vulnerability DB unless someone clicks **Scan now** / **Rescan**.
- **Queue:** deduplicated by image ID, `SCAN_CONCURRENCY` scans at once (default 2, at most 8), `SCAN_TIMEOUT_MINUTES` per scan (default 10). Priority: manual and pull-triggered scans first, then new images seen in Docker events and the daily rescan, then the initial scan. Queued scans survive a restart, and one that is running when Rampart is stopped goes back to the queue; a scan cut short by a crash is marked failed.
- **Agents:** an image on an agent's host is exported to Rampart over the agent's tunnel to be scanned: one export per agent at a time, behind local work unless you start the scan or pulled the image, and only images up to `SCAN_AGENT_MAX_MB` (default 2048).
  - **While the agent isn't connected, its scans wait for it**, with no time limit (also after a restart of Rampart, which every agent needs a moment to reconnect to), and don't hold up the scans of other hosts. If the connection drops while the image is read, the scan goes back to the queue, up to three times. Another connected host that has the same image takes the scan over.
  - The Vulnerabilities page of that environment lists what is waiting. Anyone who may scan there (`scans:run`) can cancel one scan or all of them; each is audited (`scans.cancel`). A cancelled scan isn't queued again by itself, apart from the daily rescan of images in use. Revoking the agent or deleting the environment drops its waiting scans.
- **Triggers:**
  - **At startup**, every in-use image that was never scanned is queued at the lowest priority, one at a time, so manual scans still go first. The Vulnerabilities page shows the progress ("Initial scan: 4 of 23").
  - **Pull through Rampart:** the pulled image is scanned first.
  - **Docker events** (`pull`, `tag`, `load`, `import`): a new image ID is queued.
  - **Daily rescan:** after the vulnerability DB updates (checked every `TRIVY_DB_UPDATE_HOURS`, default 6), in-use images scanned on an older DB are queued again, at most once every 20 hours.
  - **Scan now** (`scans:run`): always runs, and is audited (`scans.scan`). Automatic scans are not audited one by one.
- **What's stored:** per scan, the counts by severity, how many have a fix, the OS and whether it is end of life; per vulnerability the ID, package, path, installed and fixed version, severity and title ("fix available" = a fixed version exists). Detail rows are kept for the latest 3 scans of an image; older scans keep their summary. **Secrets:** only the file path, layer, rule ID, category and title. Trivy's matched text and surrounding code are dropped while parsing and never stored, logged or returned; the image's own config (env vars) is dropped too. Tests check the database and every API response for a planted token.
- **Accepting a CVE** (`scans:accept`, admin): a reason (at least 10 characters) and an expiry (default 90 days, at most 365), like posture acceptances. It is scoped to **environment + image repository + CVE ID** (`docker.io/library/alpine` + `CVE-2021-36159`), so it still applies to tags and rebuilds pulled later. Accepted CVEs leave the counts, the critical number and the image rules. Extending replaces the acceptance (the old row is kept as "extended"); revoking ends it. Both are audited (`scans.accept`, `scans.revoke`).
- **Posture integration:** image rules use each image's latest scan, without accepted CVEs, and apply to every container using the image (so they count toward container, stack and environment scores):

  | Rule | What it flags | Severity |
  | --- | --- | --- |
  | `RP-I001` | Critical vulnerabilities with a fix available | high |
  | `RP-I002` | Critical vulnerabilities without a fix | medium |
  | `RP-I003` | High vulnerabilities with a fix available | medium |
  | `RP-I004` | Secret found in the image | critical |

  An image that hasn't been scanned yet shows as "Not scanned" and produces no finding. When a container moves to such an image, its existing image findings keep their status (flagged "awaiting scan", score unchanged) until the scan finishes, then they are judged on the new image.
- **Where:** the Vulnerabilities page (images grouped by worst severity; in-use containers, critical/high/medium/low, fixable, last scanned, status), the image page (a virtualized CVE table with severity, fix, package and acceptance filters and NVD/GitHub advisory links; Secrets; scan history), a CVE summary on each container's Overview, and **Critical CVEs** on the Overview: distinct non-accepted critical CVE IDs across images in use, with the number of images ("3 · in 2 images"). **Settings → Scanner** shows the Trivy version, the DB dates and errors, the settings and the queue.
- **Permissions:** `scans:read` for every role, `scans:run` (scan now, update the DB now) for operator and admin, `scans:accept` for admin.
- **Vulnerability DB:** cached in `<data dir>/trivy`. Rampart downloads it on startup and every `TRIVY_DB_UPDATE_HOURS`; the Java DB is only fetched the first time an image contains Java archives. If a download fails, Settings → Scanner and the Vulnerabilities page show the error and scans fail with that reason instead of silently returning nothing. DB updates are audited as `scanner.db_update` when the DB changed or an update failed.
- **Air-gapped:** mirror the DBs to an internal OCI registry and set `TRIVY_DB_REPOSITORY` (and `TRIVY_JAVA_DB_REPOSITORY`), or copy a DB into `<data dir>/trivy/db` and set `TRIVY_SKIP_DB_UPDATE=true`. `TRIVY_OFFLINE_SCAN` (default `true`) keeps scans from contacting package registries, which can miss a few language-package details; set it to `false` to allow those lookups.
- **Socket proxy:** scanning needs `IMAGES=1` (`GET /images/{id}/json` and `/images/{id}/get`); `POST` can stay 0 for scans. Image events need `EVENTS=1`, and finding the images in use needs `CONTAINERS=1`. Without `IMAGES=1` a scan fails with "The Docker socket proxy refuses image access: allow it with IMAGES=1". Tested against `tecnativa/docker-socket-proxy:v0.4.1` and `3.4` (the base of Rampart's proxy image).
- **Resources:** a scan needs free disk space of about the image size in the data dir, and memory for Trivy (the recommended compose file gives Rampart 2 GB; very large images may need more, or `SCAN_CONCURRENCY=1`).

### Dashboard

- **Home (`/`):** with two or more environments you can read, the **Fleet** view: one row per environment, grouped Unreachable / At risk / Healthy, with status, score and grade, the score change vs 7 days ago (an arrow and a signed number), critical CVEs, open findings, containers running/total and last seen. Each column needs its permission in that environment (`posture:read`, `scans:read`); an offline environment shows its last snapshot, labelled "as of". With one environment, `/` opens it. ⌘K → "Home", "Fleet"; the logo links home.
- **Environment overview:** the summary strip, the posture score and top findings, then:
  - **Posture trend** (30 or 90 days): the daily score and the open findings stacked by severity, with a tooltip per day, arrow-key navigation and a screen-reader table. Days with no snapshot (environment offline) are gaps.
  - **What changed since yesterday** (the last 24 hours): new and fixed findings, new critical CVEs (critical, not accepted, in images in use, and found by no earlier scan of this environment's images), stack deploys/downs (with their real result) and creates/deletes, containers removed through Rampart, new and gone services, and the container count vs yesterday's snapshot (which also catches changes made outside Rampart). Built only from finding history, scans and the audit log. Who did it is shown to `audit:read` holders only.
  - Recent activity (admins).
- **Snapshots:** `posture_snapshots` holds one row per environment per **UTC day**: score, grade, open findings by severity, critical CVEs and containers running/total, as of the first evaluation of that day (written once, never updated). Kept 400 days. Dates in the UI are shown in your locale; snapshot days stay UTC days.
- **Getting started:** a per-user checklist on Home and the overview until it's complete or dismissed: environment connected → first scan finished → posture reviewed (you opened the Posture page) → first risk accepted or fixed (shown to those who can accept a risk) → invite a teammate (shown to user admins only; done once anyone else has an account) → turn on two-factor (a recommendation: **Skip** removes that step alone). Steps already done fold into one line. Visiting and dismissing are audited (`onboarding.posture_viewed`, `onboarding.dismiss`).

### Users and access

Admins only (`users:read`, `users:manage`). ⌘K → "Users", "Invite user", "My account".

- **Invite** (`/settings/users`, `I`): name, email and one or more grants. The user is created right away with status Invited, and you get a one-time link to copy (`/invite#…`). It's shown once, works once and expires after 72 hours. Rampart stores only its SHA-256 hash, and the token sits after the `#` so it never reaches server logs or a `Referer`. The invitee chooses their own password (at least 12 characters). There's no email yet: send the link yourself. A new link for the same user voids the previous one.
- **Reset link:** the same kind of link for an existing user. Using it signs them out everywhere. The CLI below still works if no admin can sign in.
- **Grants:** a role (`admin`, `operator`, `viewer`), either global or scoped to one environment. A user can hold several. Adding, changing or removing a grant takes effect on the next request, and open log streams and terminals are re-checked and closed if access is gone. The user page shows the effective permissions per environment.
- **Disable / enable:** disabling signs the user out everywhere, closes their sockets and voids their unused invite or reset links. Sign-in attempts then get the same "Invalid email or password" as a wrong password; the audit row records the real reason (`account_disabled`). There's no hard delete, so audit rows keep the user id.
- **Last admin:** you can't disable, demote, rescope or remove the global admin grant of the last enabled global admin with a password, yourself included.
- **Sessions:** admins can list a user's sessions (created, last active, IP, browser) and revoke one or all. Everyone can do the same for their own on `/settings/account`, where they can also change their password (this needs the current one and signs out their other sessions).
- **Two-factor (TOTP):** set it up on `/settings/account` with any authenticator app: scan the QR code or type the key, then confirm with a code. You get 10 backup codes, shown once and stored only as HMAC hashes. Each backup code works once. There are no email or SMS codes and no "trust this device". Five wrong codes lock 2FA for the account for 15 minutes, and code attempts are also limited to 6 a minute per IP. Admins can reset a user's 2FA, which signs that user out.
- **Requiring 2FA** is optional and off on a new install. Rampart recommends 2FA instead, with a step on the getting-started checklist and a note on `/settings/account`; each user can dismiss either, for good. To require it, set **Require 2FA** on `/settings/users` to **Admins only** (anyone with an admin grant, global or scoped) or **Everyone**. Whoever it applies to gets 72 hours from the first time it does, with a banner. After that, they can only set up 2FA until they do, and once it's on they can't turn it off. Losing the admin grant lifts an admins-only requirement; regaining it starts a new grace period. Switching between the two settings doesn't restart a grace period that is already running. Installs upgraded from 0.7 or earlier keep what they had, which was "required for admins" unless someone had turned it off.
- **Audited:** `users.invite`, `users.invite_create`, `users.invite_accept`, `users.invite_expired`, `users.reset_link_create`, `users.reset_link_use`, `users.reset_link_expired`, `users.grant_add` / `_change` (before and after) / `_remove`, `users.disable`, `users.enable`, `users.session_revoke`, `users.sessions_revoke`, `users.2fa_reset`, `account.password_change`, `account.2fa_setup` / `_enrol` / `_disable` / `_backup_codes`, `account.notice_dismiss`, `auth.2fa_verify`, `settings.update` (with the values before and after). Tokens, codes and secrets are never logged.

### Notifications

**Settings → Notifications** in the sidebar, for admins with a global grant (`notifications:manage`). ⌘K → "Notifications", "Add notification channel".

- **Channels:** a generic webhook (signed JSON), Slack, Discord, ntfy, Gotify, Telegram and email (SMTP). Each one picks its events, optionally only some environments and a minimum severity, and whether to send each event at once or as a digest (every 5 minutes up to once a day). New channels start with every event checked and a minimum severity of **high**, so a first channel isn't noisy; the editor marks the checked events that the minimum filters out.
- **Events**, each sent with a severity and a link to the page that explains it:

  | Group | Events |
  | ----- | ------ |
  | Findings and vulnerabilities | new critical or high finding, new fixable critical CVE, secret found in an image |
  | Policies and deploys | deploy blocked by policy, break-glass override used, stack or environment policy weakened |
  | Audit integrity | audit chain verification failed |
  | Operations | environment offline / back online, scanner DB update failing, notification channel paused |
  | Access and accounts | new admin grant, 2FA reset, user disabled, repeated failed sign-ins (5 for one account in 15 minutes) or a 2FA lockout, an agent connecting from an address it hasn't used before |

  The environment filter applies to events that belong to one environment; audit, scanner and account events are always sent. Repeats of the same event (same finding, same image, same account) are sent once within a window. Critical events and account security events skip the digest and go at once.
- **Links** use `BETTER_AUTH_URL`. When it isn't set, messages are sent without links, and the page says so.
- **Delivery:** a queue in the database. A failed delivery is retried after 30 s, 2 min, 10 min, 30 min and 2 h (a `Retry-After` up to an hour is honoured). A channel whose deliveries fail for good 5 times in a row is **paused**: nothing more is queued for it, the other channels get a "channel paused" event, and every page shows a strip to admins until someone resumes it. Each channel keeps a delivery log (status, HTTP response, error, tries) of its last 200 deliveries, for 30 days. **Send test** sends a test message right away and shows the result.
- **Credentials** (webhook URLs, tokens, the ntfy topic, the SMTP password, the signing secret) are encrypted at rest (AES-256-GCM, with a key in `/data/secret-key` or `RAMPART_SECRET_KEY`) and write-only: the API and UI only ever show their last 4 characters. Messages carry names, ids, counts and links, never env values, compose content or secrets.
- **Webhook format:** `POST` with a JSON body `{ "schema": "rampart.notification/v1", "kind": "event" | "digest" | "test", "id", "sentAt", "events": [...] }` and the headers `X-Rampart-Event`, `X-Rampart-Delivery` and `X-Rampart-Signature: t=<unix time>,v1=<hex HMAC-SHA256 of "<t>.<body>" with the signing secret>`. Rampart generates a signing secret when you leave it empty and shows it once. Check the signature and reject old timestamps:

  ```js
  const [t, v1] = header.split(",").map((p) => p.split("=")[1]);
  const ok = crypto.timingSafeEqual(Buffer.from(v1, "hex"), crypto.createHmac("sha256", secret).update(`${t}.${rawBody}`).digest())
    && Math.abs(Date.now() / 1000 - Number(t)) < 300;
  ```

- **Outbound requests (SSRF):** notifications go to public addresses only. Private, loopback, link-local, cloud metadata and other reserved addresses are refused, including IPv4 inside IPv6 forms, after DNS (the connection then goes to the checked address) and on every redirect. Only `307`/`308` redirects are followed (at most 3); others fail. **Private hosts** (on the same page) opens a host name, IP or private range, for a self-hosted ntfy, Gotify, SMTP server or webhook on your network; loopback, link-local and metadata addresses can't be opened. Whatever the list says, the Docker endpoints Rampart talks to (`DOCKER_HOST` or the socket proxy, and every environment's endpoint) and Rampart's own addresses are always blocked; the page lists them. Agent environments' endpoints are unix sockets in the data dir (`/data/agents`), which notifications can't address at all: they only open TCP connections to checked addresses. Plain SMTP (no TLS) is only allowed to private hosts on the list.
- **Audit:** `notifications.channel_create`, `.channel_update` (which fields changed; for credentials only their names), `.channel_delete`, `.channel_resume`, `.channel_test`, `.channel_pause` (by Rampart), `.settings_update`.

### Deploying with the socket proxy

The recommended [compose.yml](compose.yml) runs Rampart next to its socket proxy ([`tecnativa/docker-socket-proxy`](https://github.com/Tecnativa/docker-socket-proxy), rebuilt with current Alpine fixes as `docker.io/lo119/rampart-socket-proxy`). Only the proxy mounts the socket, and Rampart reaches it through `DOCKER_HOST=tcp://socket-proxy:2375` on an internal network. The proxy starts as root just long enough to read the group that owns the mounted socket, then runs HAProxy as `nobody` with that group, no capabilities and no-new-privileges (`docker/socket-proxy/drop-privileges.sh`, also the app image's entrypoint), so nobody has to look up `DOCKER_GID`. Posture checks the user each container's main process really runs as, so this passes RP-C008. The proxy allows `CONTAINERS`, `IMAGES`, `NETWORKS`, `VOLUMES`, `INFO`, `VERSION`, `EVENTS` (posture, new images), `SYSTEM` (volume sizes), `DISTRIBUTION`, `EXEC` (terminal) and `POST`, and refuses build, swarm, secrets, configs, plugins and auth.

### Reset a password

Rampart doesn't send email, so passwords are reset from the server:

```sh
pnpm --filter api reset-password <email>                        # source checkout
docker compose exec -it rampart node dist/reset-password.mjs <email>   # the image
```

It uses the same database and config as the API (`apps/api/.env`, `RAMPART_DATA_DIR`, `DATABASE_PATH`). It prompts twice for the new password (at least 12 characters, hidden; when stdin isn't a terminal it reads two lines). It then revokes all of that user's sessions and writes an audit row with `actor: "cli"` and the OS user.

Lost authenticator and no backup codes:

```sh
pnpm --filter api reset-password <email> --reset-2fa                   # new password and 2FA removed
pnpm --filter api reset-password <email> --reset-2fa --keep-password   # 2FA removed only, no prompt
```

`--reset-2fa` removes the authenticator and backup codes (`user.reset_2fa` in the audit log). If 2FA is required for that user, a new grace period starts at their next sign-in. 2FA secrets are encrypted with the auth secret (`BETTER_AUTH_SECRET`, or the one generated in the data dir). Back it up with the database: if it's lost, every enrolled user has to be reset with `--reset-2fa`.

### Rotate Rampart's identity

Rampart has an identity key (`/data/identity-key`, mode 600, in backups, never returned by the API). Agents pin it when they enroll and check it on every connection, so a copy of it, together with Rampart's TLS key, could pass for Rampart to your agents. If either may have leaked (a lost backup, a compromised data volume), rotate it:

```sh
pnpm --filter api rotate-identity --yes                               # source checkout
docker compose exec rampart node dist/rotate-identity.mjs --yes       # the image
```

It writes a new identity key, revokes every agent's key, deletes unused enrollment tokens and records `agents.identity_rotated` in the audit log (`actor: "cli"`). A running Rampart picks up the new key by itself and closes the agents' tunnels within 30 seconds. Agents refuse the new identity, and Rampart refuses the old agent keys, so nothing reconnects by itself: enroll each agent again from **Environments** with a new token. If the TLS key may have leaked too, replace the certificate (delete `/data/certs/self-signed.*` for the generated one) before enrolling again.

## Security notes

- **Audit log:** every POST/PUT/PATCH/DELETE is recorded in `audit_log` (user, action, target, IP, outcome), including refused requests, logins (successful and failed) and logouts. Request bodies are never stored. Unauthenticated failures are capped at one row per IP per minute, with a count of what was dropped. SQLite triggers reject UPDATE and DELETE on the table.
- **RBAC:** roles are `admin`, `operator` and `viewer`, granted globally or per environment. Every API route needs `requirePermission()` / `requireAuth()` or an explicit public exemption, and a test enforces this.
- **WebSockets:** authenticated by the session cookie, Origin-checked, capped per user and closed when access ends. Terminal input and output are never stored.
- **Sessions:** last 8 hours and slide while you're active. No cookie cache, so revoking a session, changing roles or disabling a user takes effect immediately.
- **Sign-in:** 5 attempts a minute per IP. Wrong password, unknown email and disabled account all get the same answer. TOTP 2FA is available to every user, and an admin can require it for admins or for everyone (see [Users and access](#users-and-access)).
- **HTTPS:** on by default (9443), with a self-signed certificate until you add yours; session cookies are `Secure` (`__Secure-` prefix). Cookie-carrying requests and WebSocket handshakes must come from the origin they were sent to (or `BETTER_AUTH_URL`, when set).
- **Outbound requests:** notifications only reach public addresses and the private hosts an admin allows; Docker endpoints and Rampart's own addresses are never reachable (see [Notifications](#notifications)).
- **Client IP:** taken from the socket. Set `TRUST_PROXY=true` only behind exactly one reverse proxy.

## Workspace

| Path | What |
| --- | --- |
| `apps/api` | Hono API on Node (`@hono/node-server`) |
| `apps/web` | Next.js App Router UI |
| `packages/shared` | Zod schemas and types shared by API and web |
| `packages/db` | Drizzle schema, migrations, SQLite client |
| `packages/policy` | Posture rules, compose normalizer and scoring (pure, no I/O) |
| `packages/ui` | shadcn/ui components and design tokens |

## Scripts

| Command | What |
| --- | --- |
| `pnpm dev` | API and web in watch mode |
| `pnpm build` | Production build (API bundle + Next standalone) |
| `pnpm test` | Vitest |
| `pnpm lint` / `pnpm check-types` | ESLint / TypeScript |
| `pnpm db:generate` | Generate a migration after changing `packages/db/src/schema` |
| `pnpm --filter api backup` | Back up the database and auth secret (`<data>/backups/`) |
| `scripts/dogfood.sh` | Release gate: build both images, run them on dind, let Rampart check itself |
| `scripts/release-notes.mjs` | GitHub Release notes from conventional commits (used by `release.yml`) |

## Security

Report vulnerabilities privately: see [SECURITY.md](SECURITY.md). Contributions: [CONTRIBUTING.md](CONTRIBUTING.md). Changes: [CHANGELOG.md](CHANGELOG.md).

## License

Rampart is free software under the [GNU Affero General Public License v3.0 only](LICENSE) (`AGPL-3.0-only`). If you run a modified version for others over a network, you must offer them its source.
