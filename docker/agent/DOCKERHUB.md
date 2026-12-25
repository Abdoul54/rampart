<!-- description: Rampart's agent: connects a Docker host to Rampart over pinned TLS. Never listens. -->

# Rampart agent

Connects a Docker host to [Rampart](https://hub.docker.com/r/lo119/rampart), the Docker management UI that shows what's running and what's insecure. The agent runs on that host next to its Docker socket and dials out to Rampart over TLS. It never listens, so the host needs no open port.

- **Mutual trust.** The agent pins Rampart's TLS key and identity key, and Rampart knows the agent's key. On every connection each side signs the other's challenge. Enrollment uses a one-time token that expires after an hour.
- **Allow-listed.** The agent relays only the Docker API sections Rampart uses (never secrets, configs, swarm, plugins, builds or registry logins), with caps on streams, message size and request rate.
- **Two modes, enforced by the agent.** `full` lets Rampart manage the host, which is root-equivalent control of it. `read-only` lets Rampart list, inspect, read logs and stats and scan images, and the agent refuses everything else, even if Rampart asks.
- **Its own audit trail.** It logs every request that changes something, and every refusal, to its output: method, path, stream, result. Never bodies or environment variables.
- **Locked down.** It starts as root only to read the socket's group, then runs as 1000:1000 with that group, no capabilities and no-new-privileges, on a read-only root filesystem.

## Enroll, then run

In Rampart, open **Environments → Add → Agent**. Save the env file it shows as `rampart-enroll.env` on the host, then:

```sh
docker run --rm --env-file rampart-enroll.env -v rampart-agent:/data lo119/rampart-agent:0.8 enroll
rm rampart-enroll.env
curl -fsSLO https://raw.githubusercontent.com/Abdoul54/rampart/v0.8.1/compose.agent.yml
docker compose -f compose.agent.yml up -d
```

The env file keeps the token out of your shell history, and the token is spent in a container that's removed right away. The [README](https://github.com/Abdoul54/rampart#remote-hosts-agent) has the `docker run` variant, read-only mode, repinning after a certificate change, and revoking.

Run the agent with the same minor version as Rampart. Tags follow Rampart's: `0.8.1` (immutable), `0.8.1-rN` (weekly rebuilds), `0.8` (floating), `latest` (the newest release; deploy `0.8`, the same minor as Rampart). Hit a Docker Hub rate limit? Use the identical GHCR mirror: `ghcr.io/abdoul54/rampart-agent:0.8`.

## Verify the image

```sh
cosign verify docker.io/lo119/rampart-agent:0.8 \
  --certificate-identity-regexp '^https://github\.com/Abdoul54/rampart/\.github/workflows/release\.yml@refs/tags/v0\.8\.[0-9]+$' \
  --certificate-oidc-issuer https://token.actions.githubusercontent.com
```

Source: [apps/agent](https://github.com/Abdoul54/rampart/tree/main/apps/agent) and [docker/agent](https://github.com/Abdoul54/rampart/tree/main/docker/agent) in the Rampart repository. License: AGPL-3.0-only. Security reports: [SECURITY.md](https://github.com/Abdoul54/rampart/blob/main/SECURITY.md).
