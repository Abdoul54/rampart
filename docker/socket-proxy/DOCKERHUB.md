<!-- description: Rampart's Docker socket proxy: tecnativa/docker-socket-proxy rebuilt with Alpine fixes. -->

# Rampart socket proxy

The Docker socket proxy that [Rampart](https://hub.docker.com/r/lo119/rampart) talks to: [`tecnativa/docker-socket-proxy`](https://github.com/Tecnativa/docker-socket-proxy) (HAProxy), pinned by digest and rebuilt with every Rampart release and weekly with current Alpine security fixes. Its configuration is upstream's, unchanged.

It is the one container in Rampart's deployment that mounts the Docker socket. It starts as root only to read the socket's group, then runs HAProxy as `nobody` with that group, no capabilities and no-new-privileges: no `DOCKER_GID` to look up. It allows only the Docker API sections Rampart uses (containers, images, networks, volumes, events, exec…) and refuses the rest (build, swarm, secrets, configs, plugins, auth).

## Use it through Rampart's compose.yml

It isn't meant to be run on its own. Rampart's recommended [`compose.yml`](https://github.com/Abdoul54/rampart#install-with-docker-compose-recommended) runs it with the right allow-list, a read-only filesystem, only the SETUID and SETGID capabilities it needs to drop root, and an internal network:

```sh
curl -fsSLO https://raw.githubusercontent.com/Abdoul54/rampart/v0.7.1/compose.yml
docker compose up -d
docker compose logs rampart    # the setup link
```

Tags follow Rampart's: `0.7.1` (immutable), `0.7.1-rN` (weekly rebuilds), `0.7` (floating), `latest` (the newest release; deploy `0.7`, as Rampart's `compose.yml` does). Hit a Docker Hub rate limit? Use the identical GHCR mirror: `ghcr.io/abdoul54/rampart-socket-proxy:0.7`.

## Verify the image

```sh
cosign verify docker.io/lo119/rampart-socket-proxy:0.7 \
  --certificate-identity-regexp '^https://github\.com/Abdoul54/rampart/\.github/workflows/release\.yml@refs/tags/v0\.7\.[0-9]+$' \
  --certificate-oidc-issuer https://token.actions.githubusercontent.com
```

Source: [docker/socket-proxy](https://github.com/Abdoul54/rampart/tree/main/docker/socket-proxy) in the Rampart repository. Upstream license: Apache-2.0. Security reports: [SECURITY.md](https://github.com/Abdoul54/rampart/blob/main/SECURITY.md).
