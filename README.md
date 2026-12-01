# Bulkhead

Open-source Docker management UI focused on DevSecOps. Secure by default: it shows what is running **and** what is insecure.

*Contain the breach.*

## Requirements

- Node.js 24+ (developed on 26)
- pnpm 11 (`corepack enable`)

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

An environment is a Docker Engine Bulkhead connects to. On first run (while no admin exists), Bulkhead creates `local` automatically if Docker answers at `DOCKER_HOST` or `/var/run/docker.sock`. Admins add, edit and delete environments under **Settings → Environments**. Deleting one only removes Bulkhead's record and any roles scoped to it; nothing on the Docker host changes.

- **Supported endpoints:** `unix:///path/to/docker.sock` (or `/path/to/docker.sock`) and `tcp://host:port`. TLS and SSH arrive with the remote agent in Phase 2. Plain TCP has no authentication, so only use it for a socket proxy on a private network.
- **Health checks:** every 30 seconds (ping, version and info), each bounded by a 5-second timeout. Host details are kept in memory, never in the database.
- **Socket proxy:** with `tecnativa/docker-socket-proxy`, this step needs `INFO=1` and `VERSION=1` (ping is always allowed).
- **Permissions:** `environments:read` covers all roles, scoped per environment. `environments:manage` is for global admins only. Raw endpoints and raw connection errors are only returned to admins.

### Reset a password

Bulkhead doesn't send email, so passwords are reset from the server:

```sh
pnpm --filter api reset-password <email>          # source checkout
node apps/api/dist/reset-password.mjs <email>      # production build
```

It uses the same database and config as the API (`apps/api/.env`, `BULKHEAD_DATA_DIR`, `DATABASE_PATH`). It prompts twice for the new password (at least 12 characters, hidden; when stdin isn't a terminal it reads two lines). It then revokes all of that user's sessions and writes an audit row with `actor: "cli"` and the OS user.

## Security notes

- **Audit log:** every POST/PUT/PATCH/DELETE is recorded in `audit_log` (user, action, target, IP, outcome), including refused requests, logins (successful and failed) and logouts. Request bodies are never stored. Unauthenticated failures are capped at one row per IP per minute, with a count of what was dropped. SQLite triggers reject UPDATE and DELETE on the table.
- **RBAC:** roles are `admin`, `operator` and `viewer`, granted globally or per environment. Every API route needs `requirePermission()` / `requireAuth()` or an explicit public exemption, and a test enforces this.
- **Sessions:** last 8 hours and slide while you're active. No cookie cache, so revoking a session or changing roles takes effect immediately.
- **Client IP:** taken from the socket. Set `TRUST_PROXY=true` only behind exactly one reverse proxy.

## Workspace

| Path | What |
| --- | --- |
| `apps/api` | Hono API on Node (`@hono/node-server`) |
| `apps/web` | Next.js App Router UI |
| `packages/shared` | Zod schemas and types shared by API and web |
| `packages/db` | Drizzle schema, migrations, SQLite client |
| `packages/ui` | shadcn/ui components and design tokens |

## Scripts

| Command | What |
| --- | --- |
| `pnpm dev` | API and web in watch mode |
| `pnpm build` | Production build (API bundle + Next standalone) |
| `pnpm test` | Vitest |
| `pnpm lint` / `pnpm check-types` | ESLint / TypeScript |
| `pnpm db:generate` | Generate a migration after changing `packages/db/src/schema` |
