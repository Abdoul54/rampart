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
[![Docker Hub](https://img.shields.io/docker/v/abdoul54/rampart?sort=semver&label=docker%20hub)](https://hub.docker.com/r/abdoul54/rampart)

## Quick start

Rampart ships as one image on Docker Hub ([`docker.io/abdoul54/rampart`](https://hub.docker.com/r/abdoul54/rampart), `linux/amd64` and `linux/arm64`) and runs with the recommended [compose.yml](compose.yml): non-root, read-only root filesystem, no capabilities, and Docker reached through a socket proxy ([`docker.io/abdoul54/rampart-socket-proxy`](https://hub.docker.com/r/abdoul54/rampart-socket-proxy)) instead of the raw socket. Both images are signed: [verify them](#verify-the-image) before you run them.

```sh
curl -fsSLO https://raw.githubusercontent.com/Abdoul54/rampart/v0.1.1/compose.yml
export DOCKER_GID=$(stat -c %g /var/run/docker.sock)   # the group that owns the Docker socket
docker compose up -d
docker compose logs rampart | grep -A2 'setup token'  # one-time token, printed until the admin exists
```

> Hit a Docker Hub rate limit? Use the identical GHCR mirror: `ghcr.io/abdoul54/rampart:0.1`. Same digests and signatures; set it before `docker compose up -d`:
> `export RAMPART_IMAGE=ghcr.io/abdoul54/rampart:0.1 RAMPART_PROXY_IMAGE=ghcr.io/abdoul54/rampart-socket-proxy:0.1`

Open http://localhost:3000/setup, paste the token and create the first admin. To serve it on another URL, set `RAMPART_URL` (for example `RAMPART_URL=https://rampart.example.com`, behind your TLS proxy) before `docker compose up -d`.

`compose.yml` uses the `0.1` tags, which follow 0.1.x patch releases and the weekly rebuilds that pick up Alpine security fixes. To freeze a version, use an immutable tag (`0.1.1`, `0.1.1-r1`) or a digest instead (see [Image tags](#image-tags)). There is no `:latest`: Rampart's own posture rules flag it.

Everything Rampart keeps is in the `rampart-data` volume (`/data`): the SQLite database, the generated auth secret, stack working folders and the Trivy databases. Docker itself stays the source of truth for containers, images, volumes and networks.

### Upgrade

[Back up](#backup-and-restore) first. With the `0.1` tags, pulling gets the newest 0.1.x patch or rebuild. For a new minor version (`0.2`), change the tags in `compose.yml` first (or set `RAMPART_IMAGE` and `RAMPART_PROXY_IMAGE`). Then:

```sh
docker compose pull
docker compose up -d
docker compose logs rampart | grep -E '\[(db|api)\]'   # [db] schema <tag> (N of N migrations, M applied now)
```

Database migrations run at startup. Going back to an older version after a migration isn't supported: restore the backup taken before the upgrade instead. Stopping is graceful: open terminals end with "Rampart is restarting", running scans go back to the queue, and the database is checkpointed and closed within Docker's 10-second stop timeout.

### Backup and restore

The backup command copies the database (SQLite's online backup, safe while Rampart runs) and the auth secret into `/data/backups/<UTC time>/`. Copy it off the volume: a backup that sits next to the original isn't one.

```sh
docker compose exec rampart node dist/backup.mjs
docker compose cp rampart:/data/backups/<UTC time> ./rampart-backup
```

Keep the auth secret with the database: without it sessions end, and 2FA enrolments can't be read (every enrolled user would need `--reset-2fa`). If you set `BETTER_AUTH_SECRET` yourself, there is no secret file and you keep that value instead. The Trivy databases aren't backed up; Rampart downloads them again. Stack folders are rebuilt from the database on the next deploy.

Restore into a stopped Rampart:

```sh
docker compose stop rampart
docker compose run --rm --no-deps -T --entrypoint sh rampart -c \
  'umask 077 && rm -f /data/rampart.db-wal /data/rampart.db-shm && cat > /data/rampart.db' < rampart-backup/rampart.db
docker compose run --rm --no-deps -T --entrypoint sh rampart -c \
  'umask 077 && cat > /data/auth-secret' < rampart-backup/auth-secret
docker compose start rampart
```

### Verify the image

Release images are built, gated, pushed and signed only by [`release.yml`](.github/workflows/release.yml), at a release tag. The same bytes go to Docker Hub and to the GHCR mirror, so an image has the same digest in both, and it is signed in both. Each image is signed keylessly with cosign (GitHub OIDC, recorded in Sigstore's public transparency log). It carries a SLSA build provenance attestation on the image index and an SPDX SBOM on each platform image. Weekly rebuilds (`-rN`) run the same workflow at the same tag, so they have the same signing identity. Each [GitHub Release](https://github.com/Abdoul54/rampart/releases) lists its digests and the exact commands.

With cosign v3, for one release, from Docker Hub or from GHCR:

```sh
for registry in docker.io ghcr.io; do
  cosign verify "$registry/abdoul54/rampart:0.1.1" \
    --certificate-identity https://github.com/Abdoul54/rampart/.github/workflows/release.yml@refs/tags/v0.1.1 \
    --certificate-oidc-issuer https://token.actions.githubusercontent.com
done
```

For the floating `0.1` tag (signed by whichever 0.1.x release it points to), both images:

```sh
for image in docker.io/abdoul54/rampart docker.io/abdoul54/rampart-socket-proxy \
             ghcr.io/abdoul54/rampart ghcr.io/abdoul54/rampart-socket-proxy; do
  cosign verify "$image:0.1" \
    --certificate-identity-regexp '^https://github\.com/Abdoul54/rampart/\.github/workflows/release\.yml@refs/tags/v0\.1\.[0-9]+$' \
    --certificate-oidc-issuer https://token.actions.githubusercontent.com
done
```

Verifying a tag checks the digest it points to right now. To be sure that what you verified is what runs, put that digest in `compose.yml` (`image: docker.io/abdoul54/rampart@sha256:…`).

Provenance and SBOMs, with the GitHub CLI. Attestations are stored by digest, so they cover both registries:

```sh
gh attestation verify oci://docker.io/abdoul54/rampart:0.1 --repo Abdoul54/rampart \
  --signer-workflow Abdoul54/rampart/.github/workflows/release.yml
docker buildx imagetools inspect docker.io/abdoul54/rampart:0.1   # the platform digests
gh attestation verify oci://docker.io/abdoul54/rampart@sha256:<platform digest> --repo Abdoul54/rampart \
  --predicate-type https://spdx.dev/Document/v2.3
```

### Image tags

| Tag | Moves? | What |
| --- | --- | --- |
| `0.1.1` | never | the release, as built at its tag |
| `0.1.1-r1`, `-r2`… | never | weekly rebuilds of that release's source with current Alpine packages, published only if a package changed and the dogfood gate passes |
| `0.1` | yes | the newest of the above for the newest 0.1.x patch: what `compose.yml` uses |

There is no `:latest`. See [CONTRIBUTING.md](CONTRIBUTING.md#releasing) for how releases and rebuilds work.

Every tag exists in both registries, with the same digest:

| Registry | Images |
| --- | --- |
| Docker Hub (primary) | [`docker.io/abdoul54/rampart`](https://hub.docker.com/r/abdoul54/rampart), [`docker.io/abdoul54/rampart-socket-proxy`](https://hub.docker.com/r/abdoul54/rampart-socket-proxy) |
| GHCR (mirror) | [`ghcr.io/abdoul54/rampart`](https://github.com/Abdoul54/rampart/pkgs/container/rampart), [`ghcr.io/abdoul54/rampart-socket-proxy`](https://github.com/Abdoul54/rampart/pkgs/container/rampart-socket-proxy) |

### Build the image

Official images come from the release workflow. To build your own:

```sh
docker buildx create --name rampart-builder --driver docker-container --bootstrap   # once
docker buildx build --builder rampart-builder --platform linux/amd64,linux/arm64 \
  --build-arg VERSION=0.1.1 --build-arg REVISION=$(git rev-parse HEAD) \
  -t <your-registry>/rampart:0.1.1 --push .
```

Base images are pinned by digest. The JavaScript is built once on the build machine's platform; only the runtime stage runs per architecture. The runtime holds Node, tini (PID 1, reaps Trivy and compose children), the docker CLI and compose plugin, Trivy (installed from `scripts/trivy.lock` with checksum and Sigstore signature checks; cosign exists only in a build stage), the API bundle traced to the files it loads, and Next's standalone server. npm, npx and yarn are removed. The API starts Next on `127.0.0.1:3001`, restarts it with backoff if it crashes, and reports it in `/api/health` (`checks.ui`).

The socket proxy has its own image, `docker.io/abdoul54/rampart-socket-proxy`: [`tecnativa/docker-socket-proxy`](https://github.com/Tecnativa/docker-socket-proxy) pinned by digest and rebuilt with current Alpine fixes on every release (`docker/socket-proxy/Dockerfile`, same configuration), because upstream rebuilds lag behind busybox and openssl fixes. Build it the same way, with `docker/socket-proxy` as the context.

`scripts/dogfood.sh` is the release gate: it builds both images, runs `compose.yml` as shipped on a throwaway `docker:dind`, and has Rampart scan both images and evaluate its own posture through its API. It fails on any fixable critical or high CVE, any secret, any finding other than RP-C002 on `socket-proxy`, or a shutdown slower than 10 seconds. A CVE that has no fixed upstream release yet can go in `scripts/dogfood-allow.json` with the exact package and file, a reason and an expiry date. The gate records it through Rampart's own risk acceptance, and fails again once it expires. `--seed-trivy-db .tools/trivy-cache` skips the ~1 GB Trivy DB download. In CI it runs on PRs that touch what ships, nightly on `main`, and in every release before anything is pushed ([dogfood.yml](.github/workflows/dogfood.yml), [release.yml](.github/workflows/release.yml)).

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
- API: http://localhost:3000. In production this is the only public port, and Hono proxies the UI to Next.

The API creates its SQLite database in `apps/api/data/` and applies migrations on startup. See `apps/api/.env.example` for configuration.

### First run

While no user exists, the API prints a one-time **setup token** to its logs:

```
[setup] No admin account exists yet.
[setup] Open http://localhost:3000/setup and enter this one-time setup token:

    <token>
```

Open http://localhost:3001/setup (dev) and paste it to create the first admin. The token changes on every restart, and `/setup` closes for good once the admin exists. Public sign-up is disabled.

### Environments

An environment is a Docker Engine Rampart connects to. On first run (while no admin exists), Rampart creates `local` automatically if Docker answers at `DOCKER_HOST` or `/var/run/docker.sock`. Admins add, edit and delete environments under **Settings → Environments**. Deleting one only removes Rampart's record and any roles scoped to it; nothing on the Docker host changes.

- **Supported endpoints:** `unix:///path/to/docker.sock` (or `/path/to/docker.sock`) and `tcp://host:port`. TLS and SSH arrive with the remote agent in Phase 2. Plain TCP has no authentication, so only use it for a socket proxy on a private network.
- **Health checks:** every 30 seconds (ping, version and info), each bounded by a 5-second timeout. Host details are kept in memory, never in the database.
- **Socket proxy:** with `tecnativa/docker-socket-proxy`, this step needs `INFO=1` and `VERSION=1` (ping is always allowed).
- **Permissions:** `environments:read` covers all roles, scoped per environment. `environments:manage` is for global admins only. Raw endpoints and raw connection errors are only returned to admins.

### Containers

Listed live from Docker and never stored. Open them from **Containers** in the sidebar or with ⌘K / Ctrl+K.

- **Permissions** (checked per environment): `containers:read` covers all roles, `containers:operate` (start, stop, restart, kill) is for operator and admin, and `containers:manage` (remove, reveal a secret) is for admin. Every action is audited with the container's name and image.
- **Secrets:** environment variables, labels and command arguments that look like secrets are masked for everyone, in every view including raw inspect. That covers PASSWORD, SECRET, TOKEN, KEY, CREDENTIAL, AUTH, DSN and SALT names, passwords inside URLs, and `Password=…;` connection strings. Admins can reveal a single value; each reveal is audited (the variable name only) and served with `Cache-Control: no-store`.
- **Remove** requires typing the container's name. "Remove volumes" only deletes the container's anonymous volumes; named volumes are never touched.
- **Rampart's own container** (label `rampart.self=true`, or detected by its container ID) can't be stopped, restarted, killed or removed without an explicit confirmation that sends `force`.
- **Stats:** the list shows CPU and memory from one shared sample per environment, refreshed every 10 seconds with at most 8 concurrent Docker calls. CPU appears from the second sample.

**Keyboard:** ⌘K / Ctrl+K opens the command palette. In the container list, `j`/`k` move, `Enter` opens, `/` focuses search and `Esc` clears it.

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
- **Lifecycle:**
  - **Open → Fixed** when the rule stops matching.
  - **Open → Removed** when the subject has no container any more. Removed findings never count as fixed.
  - Either one reopens if the rule matches again. History is kept.
  - **Accept risk** needs an admin, a reason (at least 10 characters) and an expiry (default 90 days, at most 365). An expired acceptance reopens automatically.
  - Automatic transitions are written as one `posture.transitions` audit row per evaluation, by the system actor ("Rampart"), capped at 200 entries plus a count. `posture.accept` and `posture.revoke` get their own rows.
- **Score:** each container or compose service starts at 100 and loses 25 per critical, 10 per high, 4 per medium and 1 per low open finding, with a floor of 0. Accepted, fixed and removed findings don't count. A stack's score counts all its services' findings together. The environment score is the **average** of its subjects, and while any critical finding is open its grade can't be better than **D**. Grades: A ≥ 90, B ≥ 80, C ≥ 70, D ≥ 60, F below 60. The UI explains this under "How is this calculated?".
- **Where:** the Posture page (filters for severity, status, rule and stack; click a row for evidence, remediation with a compose snippet, affected containers, history and Accept risk), a **Findings** tab on containers and stacks, and the score and top 4 findings on the Overview.
- **Pre-deploy check:** Deploy and Redeploy run the compose rules on the stored file first, with its `.env`. Images that are already on the host are inspected (never pulled) to judge their user and healthcheck. If anything is found, a dialog lists it, and **Deploy anyway** sends the count you saw. The API refuses a deploy whose acknowledged count doesn't match the current check, and the `stacks.deploy` audit row records `acknowledgedFindings`. This is warn-only for now; blocking policies come in Phase 2. **Check compose** in the editor runs the same rules on an unsaved draft.
- **Permissions:** `posture:read` for every role, `posture:accept` (accept, extend, revoke) for admins.
- **Rampart's own containers** are labelled `rampart.self=true`. `RP-C002` on them (the socket proxy) is a **documented exception**: the panel explains why and prefills the reason, but an admin still has to accept it. The repository's [compose.yml](compose.yml) passes every other rule, and a test enforces this.
- **Limitations:** the daemon-wide `no-new-privileges` setting and user-namespace remapping aren't visible per container, so `RP-C018` and `RP-C008` don't account for them. Findings and their history live in SQLite; containers themselves are always read live from Docker.

### Scanner

**Security → Vulnerabilities** in the sidebar (the badge counts critical CVEs; ⌘K → "Vulnerabilities", "Scan image…", or type a CVE/GHSA id to jump to an image that has it). Images are scanned with [Trivy](https://github.com/aquasecurity/trivy) for vulnerabilities and secrets.

- **Install (dev):** `scripts/install-trivy.sh` downloads the version pinned in [scripts/trivy.lock](scripts/trivy.lock) into `.tools/trivy/<version>/`, checks its SHA-256 against the lock (and aborts on a mismatch), and verifies the Sigstore signature with `cosign` or the `sigstore` CLI when one is installed (`--require-signature` makes that mandatory). The API uses that binary when present, else `trivy` on `PATH`, or `TRIVY_BIN`. A test keeps the code's expected version and the lock in sync. The Docker image will install Trivy the same way.
- **Updating Trivy:** a scanner is a supply-chain target (Trivy's own release pipeline shipped a malicious v0.69.4 in March 2026, validly signed). Only move to a release that is at least **two weeks old** with no open security advisory, and update the version, all four checksums and the certificate identity in the lock together, from Aqua's `checksums.txt` verified with its Sigstore bundle.
- **How a scan runs:** Rampart exports the image from the environment's Docker (`GET /images/{id}/get`) to `<data dir>/tmp/scan-*/image.tar` (mode 600, checked for free space first), runs `trivy image --input` on it at lower CPU priority without a shell and with a minimal environment (Trivy never sees the Docker socket or Rampart's secrets), and deletes the directory afterwards, also after a failure, a timeout or a crash (leftovers are swept at startup). Trivy's layer cache stays in memory, so secret matches never land on disk. Scans never update the vulnerability DB themselves.
- **Keyed by image ID** (the config digest, `sha256:…`), with the registry digests recorded. The same image in two environments is scanned once. An image is not scanned again on the same vulnerability DB unless someone clicks **Scan now** / **Rescan**.
- **Queue:** deduplicated by image ID, `SCAN_CONCURRENCY` scans at once (default 2, at most 8), `SCAN_TIMEOUT_MINUTES` per scan (default 10). Priority: manual and pull-triggered scans first, then new images seen in Docker events and the daily rescan, then the initial scan. Queued scans survive a restart; a scan cut short by a crash is marked failed.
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
- **Getting started:** a per-user checklist on Home and the overview until it's complete or dismissed: environment connected → first scan finished → posture reviewed (you opened the Posture page) → first risk accepted or fixed → invite a teammate (shown to user admins only; done once anyone else has an account). Visiting and dismissing are audited (`onboarding.posture_viewed`, `onboarding.dismiss`).

### Users and access

Admins only (`users:read`, `users:manage`). ⌘K → "Users", "Invite user", "My account".

- **Invite** (`/settings/users`, `I`): name, email and one or more grants. The user is created right away with status Invited, and you get a one-time link to copy (`/invite#…`). It's shown once, works once and expires after 72 hours. Rampart stores only its SHA-256 hash, and the token sits after the `#` so it never reaches server logs or a `Referer`. The invitee chooses their own password (at least 12 characters). There's no email yet: send the link yourself. A new link for the same user voids the previous one.
- **Reset link:** the same kind of link for an existing user. Using it signs them out everywhere. The CLI below still works if no admin can sign in.
- **Grants:** a role (`admin`, `operator`, `viewer`), either global or scoped to one environment. A user can hold several. Adding, changing or removing a grant takes effect on the next request, and open log streams and terminals are re-checked and closed if access is gone. The user page shows the effective permissions per environment.
- **Disable / enable:** disabling signs the user out everywhere, closes their sockets and voids their unused invite or reset links. Sign-in attempts then get the same "Invalid email or password" as a wrong password; the audit row records the real reason (`account_disabled`). There's no hard delete, so audit rows keep the user id.
- **Last admin:** you can't disable, demote, rescope or remove the global admin grant of the last enabled global admin with a password, yourself included.
- **Sessions:** admins can list a user's sessions (created, last active, IP, browser) and revoke one or all. Everyone can do the same for their own on `/settings/account`, where they can also change their password (this needs the current one and signs out their other sessions).
- **Two-factor (TOTP):** set it up on `/settings/account` with any authenticator app: scan the QR code or type the key, then confirm with a code. You get 10 backup codes, shown once and stored only as HMAC hashes. Each backup code works once. There are no email or SMS codes and no "trust this device". Five wrong codes lock 2FA for the account for 15 minutes, and code attempts are also limited to 6 a minute per IP. Admins can reset a user's 2FA, which signs that user out.
- **Require 2FA for admins** (on by default, a checkbox on `/settings/users`): applies to anyone with an admin grant, global or scoped. They get 72 hours from the first time the rule applies to them, with a banner. After that, they can only set up 2FA until they do. Admins who are required to have 2FA can't turn it off. Losing the admin grant lifts the requirement; regaining it starts a new grace period.
- **Audited:** `users.invite`, `users.invite_create`, `users.invite_accept`, `users.invite_expired`, `users.reset_link_create`, `users.reset_link_use`, `users.reset_link_expired`, `users.grant_add` / `_change` (before and after) / `_remove`, `users.disable`, `users.enable`, `users.session_revoke`, `users.sessions_revoke`, `users.2fa_reset`, `account.password_change`, `account.2fa_setup` / `_enrol` / `_disable` / `_backup_codes`, `auth.2fa_verify`, `settings.update`. Tokens, codes and secrets are never logged.

### Deploying with the socket proxy

The recommended [compose.yml](compose.yml) runs Rampart next to its socket proxy ([`tecnativa/docker-socket-proxy`](https://github.com/Tecnativa/docker-socket-proxy), rebuilt with current Alpine fixes as `docker.io/abdoul54/rampart-socket-proxy`). Only the proxy mounts the socket (read-only, as an unprivileged user in the socket's group), and Rampart reaches it through `DOCKER_HOST=tcp://socket-proxy:2375` on an internal network. Set `DOCKER_GID` to the group that owns `/var/run/docker.sock` on the host (`stat -c %g /var/run/docker.sock`). The proxy allows `CONTAINERS`, `IMAGES`, `NETWORKS`, `VOLUMES`, `INFO`, `VERSION`, `EVENTS` (posture, new images), `SYSTEM` (volume sizes), `DISTRIBUTION`, `EXEC` (terminal) and `POST`, and refuses build, swarm, secrets, configs, plugins and auth.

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

## Security notes

- **Audit log:** every POST/PUT/PATCH/DELETE is recorded in `audit_log` (user, action, target, IP, outcome), including refused requests, logins (successful and failed) and logouts. Request bodies are never stored. Unauthenticated failures are capped at one row per IP per minute, with a count of what was dropped. SQLite triggers reject UPDATE and DELETE on the table.
- **RBAC:** roles are `admin`, `operator` and `viewer`, granted globally or per environment. Every API route needs `requirePermission()` / `requireAuth()` or an explicit public exemption, and a test enforces this.
- **WebSockets:** authenticated by the session cookie, Origin-checked, capped per user and closed when access ends. Terminal input and output are never stored.
- **Sessions:** last 8 hours and slide while you're active. No cookie cache, so revoking a session, changing roles or disabling a user takes effect immediately.
- **Sign-in:** 5 attempts a minute per IP. Wrong password, unknown email and disabled account all get the same answer. Admins need TOTP 2FA by default (see [Users and access](#users-and-access)).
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
