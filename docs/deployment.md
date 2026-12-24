# Deployment, Configuration & Security

[简体中文](deployment.zh-CN.md) · [Back to README](../README.md) · [Setup & Paseo](setup.md)

This guide covers Docker Compose self-hosting, upgrading existing deployments, the full environment variable reference, trust boundaries, read-only share links, SQLite storage, and known product boundaries.

## Docker Compose deployment

The image is based on `node:24-bookworm-slim`. Inside the container, Folio listens on `0.0.0.0` without publishing that port on the host. Do not add `ports:` to `docker-compose.yml`. When Cloudflare Tunnel or another reverse proxy shares the external Docker network `tunnel` with the container, the upstream origin is `http://folio:47321`.

The browser `Host` header must be listed in `DESK_ALLOWED_HOSTS` (other hostnames return `403`, and wildcard `*` is forbidden). Both `DESK_ALLOWED_HOSTS` and `FOLIO_AGENT_BASE_URL` have no defaults; Compose fails if either is missing. Put them in an uncommitted `.env` file or the current shell, replacing `folio.example.com` with your hostname:

```bash
docker network create tunnel
cp .env.example .env
# At least:
# DESK_ALLOWED_HOSTS=folio.example.com
# FOLIO_AGENT_BASE_URL=https://folio.example.com
docker compose up --build

# Optional: enable passphrase protection with hidden input.
docker compose exec folio npx tsx cli/folio.ts passphrase set
docker compose exec folio npx tsx cli/folio.ts passphrase status
# Automation: pipe one line from a secret source without echo.
# docker compose exec -T folio npx tsx cli/folio.ts passphrase set --stdin
# To disable explicitly:
docker compose exec folio npx tsx cli/folio.ts passphrase clear
```

- **Data volume:** `/data` stores SQLite and `secrets.json`. Passphrase commands read `/data` from `DESK_DATA_DIR`.
- **Paseo access:** The Paseo daemon is not bundled in this image; `127.0.0.1` inside the container is not the host daemon. Either enable relay on the host daemon and paste its pairing link on **Hosts**, or share a network namespace with Folio so a loopback address works.
- **Callback root:** `FOLIO_AGENT_BASE_URL` is injected into Paseo agents as the callback root. The webhook URL displayed in the UI remains the browser's current origin (`window.location.origin`).

### Prebuilt nightly container image

Multi-architecture nightly images (`linux/amd64` and `linux/arm64`) are built automatically from `main` every night and published to GitHub Container Registry:

- **Floating nightly tag:** `ghcr.io/achanyao/folio:nightly`
- **Commit rollback tag:** `ghcr.io/achanyao/folio:nightly-<short-sha>` (7-character commit SHA)

`:nightly` tracks the latest `main` commit and is a development preview build rather than a formal SemVer release or `latest` tag. The repository's bundled `docker-compose.yml` continues to build `folio:local` from local source (`docker compose up --build`).

To run the prebuilt image without compiling native dependencies locally, pull it and override only the image in your own Compose deployment (keeping `DESK_ALLOWED_HOSTS` without `*`, `FOLIO_AGENT_BASE_URL`, the external `tunnel` network, the `/data` volume, and no host `ports:`):

```bash
docker pull ghcr.io/achanyao/folio:nightly
```

```yaml
# Example uncommitted compose.override.yaml alongside docker-compose.yml
services:
  folio:
    image: ghcr.io/achanyao/folio:nightly
    pull_policy: always
```

To roll back or pin a specific nightly build, replace `:nightly` with `:nightly-<short-sha>`. Note that when pulling via `compose.override.yaml` you can run `docker compose up -d --no-build` so Compose does not rebuild locally.

## Upgrading existing Compose deployments

Deployments already using this Compose file keep the service name `folio`, volume `folio`, external network `tunnel`, and in-container values `DESK_CONTAINER=1`, `DESK_BIND=0.0.0.0`, `DESK_PORT=47321`, and `DESK_DATA_DIR=/data`. The host port remains unpublished.

Move the tunnel hostname that used to be hardcoded in `docker-compose.yml` into `.env` as `DESK_ALLOWED_HOSTS` and `FOLIO_AGENT_BASE_URL` (`https://` plus that hostname). The database and passphrase inside the volume do not need to be moved. Do not use the migration as a reason to set `DESK_ALLOWED_HOSTS=*` or publish a host port.

## Environment variables

| Variable | Effect |
| --- | --- |
| `DESK_BIND` / `DESK_PORT` | Listen address and port. Outside a container, `0.0.0.0` is refused. Default `127.0.0.1:47321` |
| `DESK_CONTAINER` | Set to `1` to allow binding `0.0.0.0` inside a container. Still do not map that port onto the host |
| `DESK_ALLOWED_HOSTS` | Extra allowed `Host` names. Do not write `*`. Required in Compose |
| `DESK_DATA_DIR` | Directory for SQLite, passphrase, secrets, and local attachments |
| `DESK_DEMO` | `1` uses the demo database. The directory path must contain a `demo` segment |
| `FOLIO_AGENT_BASE_URL` | Callback root injected into Paseo agents (e.g., `https://folio.example.com`). UI webhooks still show browser origin. Required in Compose |
| `FOLIO_PASEO_WEB_URL` | Web root used when task detail opens the current Paseo workspace. Default `https://app.paseo.sh`. HTTP/HTTPS only; no userinfo, query, or hash; trailing `/` removed |
| `FOLIO_ATTACHMENT_STORAGE` | `local` (default) or `s3`. Compose uses `${FOLIO_ATTACHMENT_STORAGE:-local}`; change it in `.env` or shell so it enters the container |
| `FOLIO_S3_BUCKET` / `FOLIO_S3_REGION` | Required for S3 attachment storage |
| `FOLIO_S3_ENDPOINT` / `FOLIO_S3_FORCE_PATH_STYLE` / `FOLIO_S3_PREFIX` | Optional settings for an S3-compatible store |
| `FOLIO_S3_ACCESS_KEY_ID` / `FOLIO_S3_SECRET_ACCESS_KEY` | Set as a pair, or omit both to use ambient credentials. Never commit them |
| `FOLIO_METRICS_PORT` | Optional independent Prometheus metrics listener (off by default). Must be a valid port different from `DESK_PORT`; no `/metrics` on the main port when unset |
| `FOLIO_METRICS_BIND` | Metrics listener bind address (default `127.0.0.1`). Loopback only unless `DESK_CONTAINER=1`; do not publish this port on the host |
| `FOLIO_WEBHOOK_ALLOWED_ORIGINS` | Optional comma-separated exact `scheme://host[:port]` origins allowed for local/private outbound webhook relays (no `*`, credentials, paths, queries, or fragments). Metadata blocks, redirects, and self-loops remain blocked |

For installer, CLI, and agent credential variables (`FOLIO_HOME`, `FOLIO_VERSION`, `FOLIO_REF`, `FOLIO_ARCHIVE_URL`, `FOLIO_BIN_DIR`, `FOLIO_INSTALL_DIR`, `FOLIO_SKIP_USER_PATH`, `FOLIO_INSTALL_PASEO`, `FOLIO_SKIP_PASEO_SETUP`, `FOLIO_CONFIG_PATH`, `FOLIO_BASE_URL`, `FOLIO_TOKEN`, `PASEO_HOME`), see [Setup & Paseo](setup.md) and [API & MCP Reference](api-reference.md#streaming-task-attachments).

## Trust boundary and security

Folio is a single-person tool bound to loopback by default. Without a site passphrase, anyone who can reach the workspace may read and change its data. Folio warns when listening beyond loopback without a passphrase (including `folio passphrase clear` from a shell with different bind settings), without blocking allowed access. A reverse proxy or tunnel can expose a loopback-bound site too: **no warning does not mean the site is private**. Enable a site passphrase or reliable upstream authentication before exposing it.

- Treat any legacy `owner-passphrase.txt` as a secret. Only demo mode still generates that file.
- Anyone with a client token (`desk_`) can manage all of Folio and pass `human_only` stages on your behalf. Issue client tokens only to clients you fully trust.
- The browser stores only an HttpOnly `folio_session` cookie. The CSRF token stays in memory after login. Paseo passwords and agent tokens are never stored in `localStorage`.
- Mutating human requests require `x-desk-csrf` and a same-host `Origin`.
- Non-loopback listens are refused by default; container mode allows `0.0.0.0` only inside the container. Request `Host` must be loopback unless listed in `DESK_ALLOWED_HOSTS`. Daemon endpoints cannot point at the public internet.
- Logs strip fragments such as `password=`. API responses never return passwords.
- Human acceptance routes and agent routes are separate; agent routes accept `Authorization: Bearer` only. `GET /api/tasks/:id` returns `acceptanceAction` (`accept_task` uses `POST /api/tasks/:id/accept`; `approve_final_stage` uses `POST /api/tasks/:id/stages/:stageId/approve` with `expectedRunId`, re-checked server-side; `null` means no close action).

Do not open a public issue for a vulnerability. See [SECURITY.md](../SECURITY.md).

## Read-only share links

When a site passphrase is enabled (demo included), a signed-in person can generate a time-limited read-only link for one task's stage progress:

- The URL is `/share#<token>`: the token stays in the URL fragment and is sent only as the `X-Folio-Share-Token` header — never in a query string, keeping it out of reverse-proxy path logs.
- Opening the link requires no site passphrase and starts no `folio_session`. It cannot change the task, view other tasks, or download attachments.
- Comments and the workflow (stage kind, auto-advance, and stage instruction text) are included only when selected at creation, and Folio does not redact that text.
- The full link is shown once; Folio stores only a hash.
- `folio passphrase set` keeps unexpired links. `folio passphrase clear` deletes every share link in the same transaction as the passphrase and sessions; re-enabling a passphrase does not restore them. Share links are unavailable when no passphrase is set.

## Data storage

The SQLite database lives at `data/desk/desk.sqlite` (`data/demo/desk.sqlite` in demo mode; `/data/desk.sqlite` in containers). It stores projects, tasks, artifacts, activity, connections, observation snapshots, token hashes, and sessions. An observation snapshot persists after disconnect, but the UI marks it stale rather than presenting it as a live heartbeat.

`data/` is listed in `.gitignore`. Check the running version via `folio --version`, `GET /health`, `GET /api/meta`, or **Settings → About**.

## Known product boundaries

- A turn stores only the `lastMessage` from `waitForFinish`, not the full timeline.
- If the view was idle on refresh and the other side starts just before send, the attempt can still go out as `steer`. The busy check runs at the `refresh` before send.
- A catalog of roughly a thousand sessions is truncated; archive unused sessions in Paseo.
- Folio has no organization or billing features and does not make model calls itself.
