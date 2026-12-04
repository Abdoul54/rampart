# Changelog

All notable changes to Rampart. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and versions follow [Semantic Versioning](https://semver.org/) (0.x: minor releases may break things). Each GitHub Release also lists every commit, grouped by conventional-commit type.

## Unreleased

## 0.1.3 (2026-12-04)

### Fixed

- Releases publish to Docker Hub repositories that were created on hub.docker.com but have no images yet. Docker Hub's registry reports those as unknown, like missing repositories, so the release now asks the Hub API whether the repository exists and is public. A missing or private repository still stops the release before anything is pushed.

## 0.1.2 (2026-12-04)

> **Not published.** The release stopped before pushing anything: `lo119/rampart` existed on Docker Hub but had no images yet, and the release took that as a missing repository. 0.1.2 has no images in either registry and no GitHub Release. Its changes ship in 0.1.3.

### Fixed

- Fix Docker Hub namespace (lo119): images are `docker.io/lo119/rampart` and `docker.io/lo119/rampart-socket-proxy`, and `compose.yml`, the docs and the release workflow use them. GHCR (`ghcr.io/abdoul54/…`) and the GitHub repository (`Abdoul54/rampart`) are unchanged.

## 0.1.1 (2026-12-04)

> **Not published to Docker Hub.** The release used the wrong Docker Hub namespace (`abdoul54` instead of `lo119`) and stopped before pushing anything, so 0.1.1 has no images in either registry and no GitHub Release. Its changes ship in 0.1.3.

### Added

- Images are now also published to Docker Hub (namespace: see 0.1.2). Docker Hub is now the primary address in `compose.yml` and the docs. GHCR (`ghcr.io/abdoul54/…`) stays as an identical mirror, with the same digests and signatures, for anyone who hits Docker Hub's pull rate limits.
- The images are signed in both registries, and the release checks that both serve the same digest. Provenance and SBOM attestations are keyed by digest, so `gh attestation verify` works with either registry.
- Docker Hub repository descriptions are generated from `DOCKERHUB.md`.

### Changed

- `compose.yml` pulls from Docker Hub by default. To keep using GHCR, set `RAMPART_IMAGE=ghcr.io/abdoul54/rampart:0.1` and `RAMPART_PROXY_IMAGE=ghcr.io/abdoul54/rampart-socket-proxy:0.1`.
- Releases that stop half-way can be resumed with "Re-run failed jobs": a tag that already holds the same digest is accepted, and any other digest is still refused.

## 0.1.0 (2026-12-04)

First release. Rampart is a Docker management UI that shows what is running and what is insecure.

### Added

- **Auth and access:** first-run setup with a one-time token, email and password sign-in, sessions of 8 hours that slide while you're active, and TOTP 2FA (required for admins by default) with backup codes. Roles are admin, operator and viewer, granted globally or per environment, deny by default. Includes user management, invites, reset links, session revocation and a `reset-password` CLI.
- **Environments:** the local Docker engine through a socket proxy, health checks and an environment switcher.
- **Containers:** a live list grouped by risk, inspect, start/stop/restart/remove, live stats, secret-looking env values redacted, and a ⌘K command palette.
- **Audit log:** every mutating request, WebSocket exec and sign-in, in a tamper-evident hash chain. SQLite triggers make it append-only. Includes a viewer and export.
- **Logs and terminal:** streamed container logs and a web terminal (`exec` over WebSocket), Origin-checked, capped per user and closed when access ends.
- **Stacks:** compose stacks you can create, edit, deploy, redeploy and bring down, run as background jobs with live output and a YAML editor. `.env` values echoed by compose are masked.
- **Resources:** images, volumes and networks: list, pull with progress, safe prune and remove, each behind a confirm dialog where you type the name.
- **Posture:** a pure policy engine covering privileged mode, root user, docker.sock mounts, host namespaces, added capabilities, missing limits and healthchecks, writable root filesystems, `latest` tags and plaintext secrets. Findings have a lifecycle (open, accepted with a reason and expiry, fixed), scores per container and stack, and a pre-deploy check for compose files.
- **Scanner:** Trivy image scanning keyed by image digest, CVEs with "fixed in" hints, CVE risk acceptance, and image posture rules. Trivy is pinned and verified by checksum and Sigstore signature.
- **Dashboard:** a fleet overview, posture trend, what changed, recent activity and a first-run checklist.
- **Packaging:** one image for `linux/amd64` and `linux/arm64`. Non-root (1000:1000), read-only root filesystem, tini as PID 1, graceful shutdown within 10 seconds, backup and restore commands. Ships with the recommended `compose.yml` and Rampart's own rebuilt socket proxy image.
- **Release pipeline:** the dogfood gate (Rampart must pass its own scan and posture checks before anything ships). Images are signed keylessly with cosign and carry SLSA provenance and SPDX SBOM attestations. Weekly rebuilds pick up Alpine fixes. CI runs semgrep and zizmor, and Renovate proposes updates under the 7-day (Trivy: 14-day) release-age rule.
- **Project:** AGPL-3.0-only license, a security policy with private vulnerability reporting, contributing guide, and issue and PR templates.

### Changed

- The project was renamed from Bulkhead to Rampart before release. Existing development databases (`bulkhead.db`) are adopted automatically.
