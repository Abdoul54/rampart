<!-- description: Docker management UI, secure by default: shows what is running and what is insecure. -->

# Rampart

Open-source Docker management UI focused on DevSecOps. Rampart is secure by default: it shows what is running **and** what is insecure, including posture findings, CVEs keyed by image digest, an append-only audit log, and roles per environment. *Hold the line.*

Source, documentation and issues: **[github.com/Abdoul54/rampart](https://github.com/Abdoul54/rampart)**

## Quick start

Rampart runs with its recommended `compose.yml`: non-root, read-only root filesystem, no capabilities, and Docker reached through a socket proxy (`abdoul54/rampart-socket-proxy`) instead of the raw socket.

```sh
curl -fsSLO https://raw.githubusercontent.com/Abdoul54/rampart/v0.1.1/compose.yml
export DOCKER_GID=$(stat -c %g /var/run/docker.sock)
docker compose up -d
docker compose logs rampart | grep -A2 'setup token'
```

Open http://localhost:3000/setup, paste the token and create the first admin. The [README](https://github.com/Abdoul54/rampart#quick-start) covers upgrades, backups and configuration.

Hit a Docker Hub rate limit? Use the identical GHCR mirror: `ghcr.io/abdoul54/rampart:0.1` (same digests, same signatures).

## Tags

| Tag | Moves? | What |
| --- | --- | --- |
| `0.1.1` | never | the release, as built at its tag |
| `0.1.1-r1`, `-r2`… | never | weekly rebuilds of the same source with current Alpine packages |
| `0.1` | yes | the newest of the above: what `compose.yml` uses |

There is no `latest`: Rampart's own posture rules flag it. Images are `linux/amd64` and `linux/arm64`.

## Verify the image

Every image is signed keylessly with cosign by the release workflow, and carries SLSA provenance and SPDX SBOM attestations. With cosign v3:

```sh
cosign verify docker.io/abdoul54/rampart:0.1 \
  --certificate-identity-regexp '^https://github\.com/Abdoul54/rampart/\.github/workflows/release\.yml@refs/tags/v0\.1\.[0-9]+$' \
  --certificate-oidc-issuer https://token.actions.githubusercontent.com
gh attestation verify oci://docker.io/abdoul54/rampart:0.1 --repo Abdoul54/rampart
```

Each image also passes Rampart's own dogfood gate before it is pushed: no fixable critical or high CVE, no secrets, and no posture finding but the documented socket-proxy exception.

## Links

- [README and documentation](https://github.com/Abdoul54/rampart#readme)
- [Releases and changelog](https://github.com/Abdoul54/rampart/releases)
- [Security policy](https://github.com/Abdoul54/rampart/blob/main/SECURITY.md) (report vulnerabilities privately)
- [GHCR mirror](https://github.com/Abdoul54/rampart/pkgs/container/rampart)

License: [AGPL-3.0-only](https://github.com/Abdoul54/rampart/blob/main/LICENSE).
