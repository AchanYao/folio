# Folio

[中文](README.zh-CN.md) · [API & MCP Reference](docs/api-reference.md) · [Workflow Templates](docs/workflow-templates.md) · [Releases](https://github.com/AchanYao/folio/releases)

Folio is a local task desk shared by a person and several coding agents. A task can follow a linear workflow of agent stages, human-only stages, and timed waits. The person starts, approves, sends back, and accepts work in the interface. Folio advances and closes the task from that configuration.

It is not a chat window and it is not a model runner. It does not approve tool permissions for you. A timeout is not a cancel and not a completion. If the daemon is disconnected, Folio does not invent an "executing" session.

After signing in, use **Language** at the bottom of the desktop sidebar (or inside the **Manage** dialog on narrow screens) to choose English or Simplified Chinese. The sign-in page uses the choice saved in this browser, or follows the browser's language preferences if there is no saved choice, defaulting to English if neither language matches. The overview, task board, task details, creation forms, Hosts and tokens, Workflow templates, External events, Schedules, Settings, and workspace notifications follow this choice. Task content and recorded activity stay in their original language. If the front end has not been built, the 503 page follows the browser's language preferences.

Use the moon or sun button next to **Language** in the sidebar footer (or the **Manage** dialog on narrow screens) to switch between dark and light mode without leaving your current view. An explicit choice is saved in this browser and also applies to the sign-in page. Until you choose a mode, Folio follows your system appearance without saving a preference.

On desktop, use the button next to **Folio** to collapse the sidebar into icons or expand it again. Your browser remembers the choice, even after signing out. On smaller screens, the bottom navigation stays the same.

The board’s **Finished** column lists done and closed tasks together, shows the combined count, and previews the five most recently finished. Each card is labeled Done or Closed. **View all** opens that matching history in List view without clearing your other filters. When no single status is selected, the list keeps both results under a removable Finished filter. Done and Closed stay separate in the status menu.

## Install and run Folio

### macOS, Linux and WSL2

Requires Bash, `curl`, `tar`, and Node.js with npm: 22.14+ on the 22.x line, 24.x (recommended), or 26+. Installing a missing Paseo CLI requires 22.16+ on the 22.x line. If `better-sqlite3` needs to build from source, install a C++ toolchain and Python 3 (Xcode Command Line Tools on macOS; `python3`, `make`, and `g++` on Linux).

```bash
curl -fsSL https://raw.githubusercontent.com/AchanYao/folio/main/scripts/install.sh | bash
```

The installer defaults to the latest published [GitHub Release](https://github.com/AchanYao/folio/releases) (falling back to `main` if no release is published yet). Set `FOLIO_VERSION=v1.0.0` (or `1.0.0`) to pin a specific release tag (fails without fallback if the tag does not exist), or set `FOLIO_REF` / `FOLIO_ARCHIVE_URL` to install from a branch or archive URL. It builds Folio under `~/.local/share/folio` (`$XDG_DATA_HOME/folio` if set) and links `folio` into `~/.local/bin` (`FOLIO_BIN_DIR`). If there is no conflict and the directory is not on `PATH`, the installer prints how to append it in the current shell. It does not edit shell profiles. Rerun the same installer to upgrade or reinstall without deleting user data. Stop and start the running site to load the new version.

**Local Paseo:** After Folio is installed, the installer looks for an existing Paseo without running any binary it finds. It checks an executable `paseo` on `PATH` (WSL2 skips directories on Windows `drvfs` or `9p`/`drvfs` mounts, so a Windows Paseo is not treated as installed inside WSL), `~/.local/bin/paseo`, a global npm `paseo`, and a complete Desktop install: `/Applications/Paseo.app` or `~/Applications/Paseo.app` on macOS, `/opt/Paseo` or `/usr/bin/Paseo` on Linux. Anything already installed, running or stopped, is left unchanged, even when `FOLIO_INSTALL_PASEO=1`. A partial install or a nonempty Paseo home (`~/.paseo`, or `PASEO_HOME` when set) is not absence: the installer exits nonzero with `paseo-detect`, asks nothing, installs nothing, and leaves Folio in place.

When absence is confirmed, it asks on the controlling terminal (`/dev/tty`, default **No**) before `npm install -g @getpaseo/cli`. Answer `y` or `yes` to install. Empty input, `n`, `no`, any other text, or EOF skips the CLI and exits 0. A piped installer (`curl … | bash`) or redirected stdin is not an answer. With no controlling terminal, it does not wait or install unless `FOLIO_INSTALL_PASEO=1`. That variable is the only non-interactive yes, and only after absence is confirmed; `0`, `true`, and `yes` do not count. `FOLIO_SKIP_PASEO_SETUP=1` skips detection, the question, and installation, and it wins over `FOLIO_INSTALL_PASEO=1`. The Node.js 22.16+ floor is checked only when the CLI install is about to run. If detection or installation fails, the installer exits nonzero, names `paseo-detect` or `paseo-install`, does not print raw npm output, and leaves Folio installed. Ctrl+C installs nothing and exits nonzero. It does not start or reconfigure Paseo, edit your shell profile, or add a Folio host. If npm's global bin directory is not on `PATH`, follow the printed hint.

**Connect manually:** Open Paseo Desktop or run `paseo daemon start`. After `folio start`, sign in and choose **Hosts → Add host**. Enter the daemon's loopback WebSocket URL and use **Test connection**.

### Native Windows (no WSL)

Use Windows 10 1809+ or Windows 11 (x64 or arm64), PowerShell 5.1 or 7+, and Node.js with npm: 22.14+ on the 22.x line, 24.x (recommended), or 26+. Installing a missing Paseo CLI requires 22.16+ on the 22.x line. `better-sqlite3` ships Windows x64/arm64 prebuilds. If the prebuild fails, try Node 24 of the matching architecture first. The one-line installer does not compile SQLite; installing build tools and rerunning it does not change that. For a manual source build, install Visual Studio C++ Build Tools (Desktop development with C++) and Python 3, then run `npm ci --include=dev --ignore-scripts`, `npm exec --package=node-gyp -- node-gyp rebuild --directory node_modules/better-sqlite3 --force_build=1`, and `npm run build` from a Folio checkout. Use `npm start` from that checkout; this does not update the one-line installation.

In PowerShell, run as your normal Windows user:

```powershell
irm https://raw.githubusercontent.com/AchanYao/folio/main/scripts/install.ps1 | iex
```

The installer defaults to the latest published [GitHub Release](https://github.com/AchanYao/folio/releases) (falling back to `main` if no release is published yet) and also honors `FOLIO_VERSION`, `FOLIO_REF`, and `FOLIO_ARCHIVE_URL`. Releases are built under `%LOCALAPPDATA%\Folio` (`FOLIO_INSTALL_DIR`), with `folio.cmd` in `%LOCALAPPDATA%\Folio\bin` (`FOLIO_BIN_DIR`). The installer only appends to the current **user** PATH; it never changes the machine PATH or a shell profile. Open a new terminal from Start or, if there is no conflict, use the printed PowerShell or cmd command to append to the current terminal's PATH. Set `FOLIO_SKIP_USER_PATH=1` to skip the write.

Folio keeps daily data in `%USERPROFILE%\.folio\data`, independently of the installation. `--data-dir` overrides `DESK_DATA_DIR`, which overrides `FOLIO_HOME\data`. Use a private local NTFS directory for overrides; the site CLI refuses unsafe ACLs instead of changing existing permissions. Rerun the same installer to upgrade or reinstall. The old release remains available to a running site until `folio stop` and `folio start`. The database, passphrase, connections and attachments are preserved.

**Local Paseo:** The installer checks PATH, the npm global prefix, known Desktop locations and uninstall entries, and the local Paseo homes (`%USERPROFILE%\.paseo` and `PASEO_HOME` if set), without running any binary it finds. An existing Desktop or CLI install is left unchanged whether it is running or stopped, even when `FOLIO_INSTALL_PASEO=1`. A partial install or home trace (for example, a damaged `paseo.pid`) is not absence: the installer exits nonzero with `paseo-detect`, asks nothing, and leaves Folio installed. When absence is confirmed, it asks on the real console (`CONIN$` / `CONOUT$`, default **No**) before `npm install -g @getpaseo/cli`. Answer `y` or `yes`. Empty input, `n`, `no`, any other text, or EOF skips the CLI and exits 0. Piped input (`irm … | iex`, or `echo y |`) is not an answer. With no console, it does not wait or install unless `FOLIO_INSTALL_PASEO=1`, which is the only non-interactive yes and only after absence is confirmed. `FOLIO_SKIP_PASEO_SETUP=1` skips detection, the question, and installation, and it wins over `FOLIO_INSTALL_PASEO=1`. Node.js 22.16+ on the 22.x line, 24.x, or 26+ is required only when that install is about to run. Failure exits nonzero, names `paseo-detect` or `paseo-install`, hides raw npm output, and leaves Folio installed. Ctrl+C installs nothing and exits nonzero. The installer does not start or reconfigure Paseo or add a Folio host. If npm's global directory is not on PATH, follow the printed hint.

**Connect manually:** Open Paseo Desktop or run `paseo daemon start`. After `folio start`, sign in and choose **Hosts → Add host**. Enter the daemon's actual loopback WebSocket URL (for example, `ws://127.0.0.1:6767/ws` if that is its configured listener) and use **Test connection**. If Paseo requires a password, enter it only in the separate password field. If the test fails, check whether Paseo is running, verify the port and password, and use a loopback TCP listener rather than a named pipe alone. The installer does not start, connect to, or reconfigure Paseo, request passwords, or add or edit any Folio connections.

### Start, check and stop

From any directory:

```bash
folio start
folio status
folio stop
```

`folio start` runs the daily site in the background at <http://127.0.0.1:47321> by default. A fresh site has no passphrase: open the printed URL to enter the workspace. Upgrades keep your existing passphrase, even if the old `owner-passphrase.txt` is missing. `folio status` exits with code `1` if the site is not running.

Run `folio passphrase set` to enable or change the passphrase, `folio passphrase clear` to disable it, or `folio passphrase status` to check it. Use the same `--data-dir` as the site if you customized it. `set` prompts twice without echo; for automation, pass one line from a secret source via `--stdin`, never in command arguments. Setting or clearing takes effect without a restart, ends all browser sessions, and removes any legacy `owner-passphrase.txt`. New passphrases are never written in plaintext.

On the Overview page, the first-run guide appears only when you have no project of your own and this browser has not finished or skipped it. It checks that a Paseo host is online, then creates and starts the setup task. Skip hides it; New project, New task, and the setup button in the project section stay available.

`folio stop` asks the managed instance to shut down through a private local socket or an authenticated Windows named pipe. If the site is still starting or does not respond, the command reports an error rather than force-killing a PID. Retry after startup or check the printed log path.

Use `folio start --port 47322`, `--host` to choose a loopback address, or `--foreground` (`-f`) to run until Ctrl+C. The start flags `--port`, `--host`, and `--data-dir` override `DESK_PORT`, `DESK_BIND`, and `DESK_DATA_DIR` respectively. `FOLIO_HOME` changes the default to `$FOLIO_HOME/data`. If you choose a custom data directory, pass the same `--data-dir` to `status` and `stop` (or keep `DESK_DATA_DIR` set). Only one CLI-managed instance can use a data directory; another instance needs a different directory and port. A busy port is reported as an error; Folio does not stop the service using it.

### Upload and download task attachments

Use a streaming HTTP client directly against the configured Folio service. No Folio CLI or local Folio site is needed. Append the route to the configured HTTP(S) base URL, URL-encode each ID as a path segment, and send `Authorization: Bearer <token>` on the request. Do not follow redirects or transfer file bytes via MCP or JSON/base64.

| Operation | Agent HTTP route |
| --- | --- |
| Upload | `POST /api/agent/v1/tasks/{taskId}/attachments` |
| Download from the task | `GET /api/agent/v1/tasks/{taskId}/attachments/{attachmentId}` |
| Download from a directly linked task with a stage token | `GET /api/agent/v1/tasks/{taskId}/linked/{linkedTaskId}/attachments/{attachmentId}` (the stage's own task ID comes first) |

Stream `multipart/form-data` with exactly one nonempty file part named `file`, with its filename and MIME type. Let the client set the multipart boundary. The limit is 25 MiB: expect `201` JSON with `attachment.id` and `attachment.sha256`, `400 bad_file` for an empty file, and `413 too_large` over the limit. For example, Node's `openAsBlob` and `FormData` let `fetch` stream a file-backed part. For downloads, accept a complete `200` and stream raw bytes to a safe destination; discard partial files and verify length or SHA-256 when available.

- **In a stage** (`FOLIO_TASK_ID` or `FOLIO_STAGE_RUN_ID` is nonempty): if `FOLIO_TOKEN` is set, require `FOLIO_BASE_URL` and use that pair only. Otherwise use both `baseUrl` and `token` from personal config, ignoring the stage address and `DESK_*`.
- **Outside a stage**: choose the address from `FOLIO_BASE_URL` then the deprecated `DESK_URL`, and token from `FOLIO_TOKEN` then the deprecated `DESK_TOKEN`. Only read personal config to fill missing values. Use `FOLIO_CONFIG_PATH` or `~/.config/folio/config.json` (`{"baseUrl":"https://your-folio.example","token":"…"}`).
- If configuration is missing or a request fails, do not read site credentials, browser cookies, or `mcp_servers.json`, guess a local site address, or retry with another identity. Keep tokens out of command arguments and logs; report HTTP status and a redacted error only.

### Coexisting with another `folio`

If the target command directory contains an unmanaged command, the installer refuses to overwrite it. Set `FOLIO_BIN_DIR` to a separate directory and rerun the installer. If another `folio` is on `PATH`, the installer reports the conflicting path and the full path to this installation. Use the full path to select this Folio, and check shell resolution with `which -a folio` (macOS/Linux), `Get-Command folio -All` (PowerShell), or `where.exe folio` (cmd). The installer does not reorder existing PATH entries or execute the other command.

The PyPI package `folio-cli` also uses `~/.folio` and `FOLIO_HOME`. Give the two tools separate data directories. For this Folio's site, pass `--data-dir` consistently to `start`, `status`, and `stop`, or set `DESK_DATA_DIR` / a separate `FOLIO_HOME` in its launch environment. The npm name `folio` is already taken; this repository is private in npm terms (`private: true`) and is not published to npm.

## Try the demo first

Demo mode does not connect to a real Paseo and does not write the daily database. See [GitHub Releases](https://github.com/AchanYao/folio/releases) for published versions; check the running version with `folio --version`, `GET /health`, `GET /api/meta`, or **Settings → About**. The Paseo adapter is pinned to `@getpaseo/client@0.20.3`. The license is [MIT](LICENSE). Copyright (c) 2026 Folio contributors.

The seeded task is stopped on human acceptance. The buttons are **Accept** and **Send back**. The top demo banner means no real daemon is connected.

![Seeded task waiting for human acceptance, with accept and send-back](docs/screenshots/demo-task.png)

```bash
npm ci
npm run demo
```

Open <http://127.0.0.1:47321>. The passphrase is `demo-owner`.

You can bookmark or share any main page or task detail using the address bar. A recipient with access can open the link directly; signing in or refreshing keeps the destination. Board filters and detail tabs are not part of the link.

Controls, dialogs, notifications, and tab changes use short transitions. Turn on Reduce Motion in your system settings to skip them. Switching themes or closing a dialog or search is immediate either way.

Read a task’s description and acceptance criteria directly in its detail view, beside the current actions on wide screens and below them on narrow screens. To change either field, use **Properties → Edit properties**.

In a task's **Links** tab, choose **Blocked by** to select a prerequisite, or **Blocks** to link from the prerequisite itself. Choose one of the prerequisite's stages or wait for the whole task to complete. Either task can edit the unlock condition. Use **Only tasks waiting on dependencies** in Board or List to find waiting tasks; open one to see which prerequisites are still unmet. Linking does not start a task that has not been started.

**Overview → Needs your attention** shows how long each task has been waiting, which stage or session is waiting, and any elevated send-back risk or direct downstream impact. Keep the default **Priority** order, or sort by **Longest wait** or **Most blocked**. **Needs you (N)** on the Board or List toolbar jumps to this same inbox.

- Data is in `data/demo`, separate from `data/desk`
- The demo banner reads: **Demo data · Not connected to Paseo · Your regular database is not used**
- Two sample projects are seeded. One mentions X and Douyin only so the board is readable. That is not product logic
- The agent catalog stays empty until you connect a real Paseo. An empty catalog is not a heartbeat

If `DESK_DEMO=1` points at a path that does not contain a `demo` segment, the process refuses to start.

![Demo overview. The demo banner is shown at the top, projects and tasks are seed data, and zero hosts are online](docs/screenshots/demo-overview.png)

![Demo login. The passphrase is demo-owner, and the data lives in its own demo directory](docs/screenshots/demo-login.png)

Names, links, and tasks in the demo database are seed data. The demo passphrase is separate from the optional daily site passphrase.

## Daily local mode

```bash
npm run dev
```

It listens on `127.0.0.1:47321`. Data is in `data/desk`. There is no demo banner. This is still not Paseo. It is only Folio's daily database.

A fresh daily site does not generate a passphrase or a passphrase file. To manage its passphrase from the source checkout, use `npx tsx cli/folio.ts passphrase set --data-dir data/desk` (`clear` and `status` use the same directory flag). A Paseo password you enter is stored separately in `data/desk/secrets.json`; Folio does not send it back to the browser.

Without the Vite dev server:

```bash
npm run build
npm start
```

Without `DESK_CONTAINER=1`, `DESK_BIND=0.0.0.0` exits immediately.

Check:

```bash
npm run check
```

The order is typecheck, lint, tests, then the frontend build.

## Which Node versions run

`package.json` declares `engines.node` as `>=22.14.0 <23 || >=24.0.0 <25 || >=26.0.0`, raising the 22.x floor above eslint 10 (`^20.19.0 || ^22.13.0 || >=24`) and vitest 5 (`^22.12.0 || ^24.0.0 || >=26.0.0`) because `better-sqlite3` 13 requires Node-API 10 (Node 22.14+). `.node-version` pins `24`:

- Node 22.14.0 or a newer 22 below 23. 22.13 is not enough: `better-sqlite3` 13 requires Node-API 10 (Node 22.14+)
- Node 24 (recommended; current LTS)
- Node 26 or newer

Node 23 and 25 are outside vitest 5's engines. `private: true` in `package.json` only blocks an accidental npm publish. It does not change the MIT license. Each dependency keeps its own license. A deployment image must still retain those third-party licenses. This source tree does not vendor a separate notice bundle.

## Demo and a real Paseo

| | Demo `npm run demo` | Daily database with a real Paseo |
| --- | --- | --- |
| Data | `data/demo` | `data/desk`, or `DESK_DATA_DIR` |
| Passphrase | Fixed `demo-owner` | Unset by default; optional via `folio passphrase` |
| Page | Demo banner, empty agent catalog | No demo banner |
| Daemon | Not connected, and no invented sessions | Connects to your own Paseo daemon |

The documented local endpoint is `ws://127.0.0.1:6767/ws` (<https://paseo.sh/docs/sdk> and the notes for `@getpaseo/client@0.20.3`). Port and password are whatever that machine uses. The documented client start is `npx @getpaseo/cli`.

Other devices use Paseo relay. Pairing-link parsing and the relay WebSocket address come from `@getpaseo/protocol@0.20.3`: `parseConnectionOfferFromUrl`, `parseRelayConnectionUri`, and `buildRelayWebSocketUrl`. The client passes `e2ee.daemonPublicKeyB64` to `createPaseoClient`.

Connect your own daemon:

1. Confirm it is listening. If you changed the port or set a password, use those values.
2. Start Folio and sign in. Use the daily database, not demo mode.
3. Open **Hosts** and add a connection.
   - Daemon on this computer: `ws://` or `wss://`. The host must be `127.0.0.1`, `localhost`, or `::1`, and the path must end in `/ws`. Do not put the password in the URL.
   - Another device: enable relay there first (`paseo daemon pair`, or Enable relay under the desktop "Pair device" control) and paste the full pairing link. `relay://host:port/session?key=…` is also accepted. Folio uses the public key in the link for end-to-end encryption. It does not switch to a direct public address.
4. **Test connection** only means that probe read the catalog. Long-lived observation has not started.
5. After clicking **Connect** to start live observation, sessions come from `client.agents.list` and later `agent_update` events. Status has three layers:
   - Transport: `idle / connecting / connected / disconnected / disposed`
   - Snapshot: live, or a stale snapshot left from the last observation
   - Execution: `running` with an `activeTurn` is actual execution. After a disconnect, a previous running state becomes **Stale snapshot; execution unconfirmed**. That is not a healthy heartbeat

The public `PaseoClient` does not return the daemon version. A successful connection only means the handshake with `@getpaseo/client@0.20.3` succeeded. It does not mean your installed Paseo version was checked.

Connection failures on the page correspond to: refused address, authentication failure, daemon missing a capability of this SDK, and handshake timeout. If the SDK reports a missing capability or asks you to update the host, the page includes an excerpt of the original SDK error with sensitive values redacted.

After a disconnect, the SDK `reconnect.enabled` path reconnects and then lists the catalog again. A waited turn that lost its result is recorded as **Result unknown; not resent** and is not sent again. On process restart, an unconfirmed dispatch becomes unknown the same way.

You can save several named connections, one per device. Daemon passwords and relay pairing keys stay in the server secrets file, per connection. The API tells you whether one is saved. It does not return the key or the link to the browser. Changing the endpoint or the pairing key clears that connection's old snapshot. Clearing the password does not also delete the pairing key.

## Container

The image is based on `node:24-bookworm-slim`. Inside the container the process listens on `0.0.0.0`, and it does not publish that port on the host. Do not add `ports:` to the compose file. When Cloudflare Tunnel or another reverse proxy shares the external Docker network `tunnel` with the container, the origin is `http://folio:47321`. The browser Host must be listed in `DESK_ALLOWED_HOSTS`. Any other hostname is still 403. Do not write `*`.

`DESK_ALLOWED_HOSTS` and `FOLIO_AGENT_BASE_URL` have no default. Compose fails if they are missing. Put the values in an uncommitted `.env` or in the current shell. The example hostname is `folio.example.com`. Replace it with your tunnel hostname.

```bash
docker network create tunnel
cp .env.example .env
# At least:
# DESK_ALLOWED_HOSTS=folio.example.com
# FOLIO_AGENT_BASE_URL=https://folio.example.com
docker compose up --build
# Optional: enable protection with hidden input.
docker compose exec folio npx tsx cli/folio.ts passphrase set
docker compose exec folio npx tsx cli/folio.ts passphrase status
# To disable explicitly:
docker compose exec folio npx tsx cli/folio.ts passphrase clear
```

Deployments that already use this compose file keep the service name `folio`, the volume `folio`, the external network `tunnel`, and the in-container values `DESK_CONTAINER=1`, `DESK_BIND=0.0.0.0`, `DESK_PORT=47321`, and `DESK_DATA_DIR=/data`. The host port stays unpublished. The tunnel hostname that used to be hardcoded in the compose file now has to be set by you in `.env` as `DESK_ALLOWED_HOSTS` and `FOLIO_AGENT_BASE_URL` (`https://` plus that same hostname). The database and passphrase in the volume do not need to be moved. Do not use the migration as a reason to set Host to `*` or to add a published host port.

The data volume is `/data` (SQLite and `secrets.json`). Passphrase commands use `/data` from `DESK_DATA_DIR`; for automation use `docker compose exec -T folio npx tsx cli/folio.ts passphrase set --stdin` with one line piped from a secret source. The Paseo daemon is not in this image. `127.0.0.1` inside the container is not the host daemon. The daemon on the host either exposes relay, and you paste the pairing link on the **Hosts** page, or it shares a network namespace with Folio so a loopback address works.

`FOLIO_AGENT_BASE_URL` is injected into the Paseo agent as the callback root. The webhook address shown in the interface is still the browser's current origin.

## Workflow tasks

New tasks default to Backlog. Existing Ready tasks are moved to Backlog when the database opens, without starting their workflows. REST and Admin MCP callers that used `status: "ready"` must use `"backlog"` instead (or omit the status on creation); the retired value returns `400 bad_status`.

See the [workflow template rules](docs/workflow-templates.md) for send-back limits, Paseo archival, Agent reuse, worktrees, and delay stages.

Start the workflow from the task detail. Folio snapshots the selected template at startup, even if the task then waits on a dependency or concurrency slot. Before startup, a task can specify a template or follow its current project's default. A human-only stage waits for a person. A delay stage continues when it expires. If an agent turn ends `idle` and has not delivered, the workflow waits for delivery. You can keep talking, or a person can approve or send the stage back.

A reported execution error also waits for delivery unless model failover applies. Continue in the same Paseo session if it can still run. If the work needs redoing or there is no session to continue, reject to the current or an earlier stage and give a reason. If Folio loses contact while the agent is starting or running, it keeps the run, its token and its concurrency slot and checks the same agent when the original endpoint reconnects. You cannot approve or reject during the outage, or reject while agent creation is in flight. If the online directory still cannot confirm creation, verify in Paseo that the agent did not start before rejecting to rerun. Editing a connection to point at a different endpoint does not move or replace the existing run. A late create reply or a missing entry on the new host does not revoke the original run token or free its slot.

When the last agent stage delivers, `autoAdvance: true` closes the task and `autoAdvance: false` waits for a person. A final human-only stage waits for approval. A final delay stage closes the task when it expires.

When human review hands off to a final Agent with automatic completion enabled, task detail names the stage taking over. No second acceptance is needed after the Agent delivers. If the Agent stops without delivering or its host does not inject Folio MCP, open **Workflow actions** in task detail to complete the stage manually and close the task, or send it back with a reason, when those actions are available.

Set **Send-back guidance threshold** once per template (1–20, default 3). Every new Agent stage dispatched at or above that shared count gets guidance to review the cause of rework, even if the host does not inject Folio MCP. Use **Send-back guidance** (optional) to replace the built-in English guidance. The hard limit is twice the threshold: the last available automatic send-back still runs, and the next valid automatic request parks for human action. Starting a workflow snapshots these settings and each Agent stage’s optional earlier default send-back target. Manual **Send back** still accepts the current or an earlier stage and counts toward the same total without being blocked. The count clears only on task completion or explicit **Reset send-back count**, which does not resume a parked run.

Saving an existing template in the web UI leaves snapshots unchanged, then offers a one-step patch migration when any bound, unfinished task would receive a patch or cannot migrate yet. Delivered stages stay as history. The current stage and later stages take one patch, including while a run is open, without interrupting that session. A conflicting change is skipped and reported; if nothing remains to apply, the task is skipped. An unchanged task is already current, including a rename, description edit, or model-catalog host edit. MCP `update_template` does this after saving unless you pass `migrateTasks: false`. A non-boolean value is rejected and writes nothing. Human and admin REST saves do not migrate tasks. Template create and update endpoints (human REST, admin REST, and MCP `create_template` / `update_template`) also return a non-blocking read-only `promptCheck` summary flagging repeated paragraphs (within a template or across templates) and stages over 3,000 characters without rewriting prompts or blocking saves. Do not send the removed `scope` field. See the [workflow template rules](docs/workflow-templates.md).

After editing a template, use **Migrate template version** in a single task's workflow panel to preview the patch, stage changes, and the next stage, then confirm. Confirmation does not start a run or replay delivered stages; prior deliveries and attempts remain in history. Completed, closed, and unbound tasks cannot migrate. An open run does not block safe field updates, and Folio does not message that session. If the new stages need to reuse a worktree, changing hosts blocks that change. An explicitly configured directory must match the worktree's recorded creation directory, not the agent's execution directory. If older records cannot establish the creation directory, migration with an explicit directory is blocked. Changing or clearing only the project's default directory does not break reuse of the original worktree. Canceling a single-task preview leaves that task unchanged.

In **Comments**, comments display Markdown, including pipe tables. Read-only workflow and system logs live in the collapsed **Activity log** section at the bottom of **Properties** and also render Markdown. Wide tables scroll within the comment or activity entry. Posted comments are append-only (immutable) and cannot be edited or deleted; use semantic status resolution or follow-up comments for corrections and follow-ups. Raw HTML displays as text, images do not load, and only absolute `http`, `https`, and `mailto` links are clickable.

Comments appear in a left-aligned timeline, with the newest entries at the bottom. Press Ctrl/Cmd+Enter to post or Enter for a new line. Type `@` to select one or more previously run Agent stages, or select all eligible stages. The selected mentions are highlighted inline at the cursor and in the posted comment. Delete an entire mention to omit that stage. Typed or pasted `@` text alone does not notify anyone. Folio saves the comment first and attempts one non-interrupting send to each distinct latest Agent. Receipts report each stage's outcome, not whether the Agent has read it. Folio does not retry, reopen archived sessions, or resume a workflow waiting for delivery just because a comment started a turn.

Posting successfully scrolls to reveal the new comment and its receipts. If posting fails, Folio keeps the draft.

Workflow templates can independently archive each stage's Paseo Agent after successful delivery and archive the task's dedicated Paseo Workspaces when the workflow completes. Both are off by default; bound tasks keep their snapshot settings. Workspace archival also archives its Agents and terminals, and Paseo removes managed worktree directories. Folio skips archival if it detects shared use or cannot confirm ownership or complete the sharing check against Paseo's public Agent directory (for example, if the directory exceeds the single-response limit of 200).

**Prefer reusing the stage Agent** is a separate, off-by-default template setting. A task snapshots this setting when its workflow starts and updates it only through explicit template migration. On re-entry to the same Agent stage, Folio checks the last bound Agent with Paseo and continues that session if compatible. Archived Agents and Agents with pending permissions are not resumed. When the original is confirmed unavailable, Folio creates a replacement; disconnection or an unconfirmed send instead waits for verification.

Agents started between the sharing check and the archive request can still be archived. Agents not listed in Paseo's public directory (for example, Agents whose provider is unavailable or hidden, or internal Agents) cannot be checked and are archived with the Workspace. Uncommitted changes in a removed worktree may be lost. Before sending a completed task back to a stage that needs an archived Workspace, restore that Workspace in Paseo.

Folio does not retry failed or unconfirmed archive requests; you can archive the resource manually in Paseo. If both options are enabled and the final stage is an Agent stage, Folio only proceeds with Workspace archival after Paseo confirms that Agent's archival.

If Paseo releases an idle Agent process but keeps its session, the stage waits for delivery. Resume the same Agent in Paseo to deliver the original stage run. If Folio loses contact with the host during a running or starting stage, it keeps the run and checks it automatically after reconnecting. An online execution error keeps the diagnostic available for review; a confirmed unavailable session instead tells you why the workflow stopped and how to send it back.

The older attach-and-dispatch path, for a task with no workflow:

1. Attach the task to a live session. Attaching does not send a prompt.
2. Then use **Dispatch task**. The default is `activeTurnBehavior: "steer"`. If the other side is already running, or has an unanswered permission request, this send does not happen. Only **Explicitly interrupt a running turn and send** adds `interrupt`, and a pending permission request still blocks the send. Folio does not approve it.
3. One detail view shares one idempotency key. Clicking again does not send a second copy. The daemon also receives `messageId`.
4. While the task is unbound, Folio updates it from `waitForFinish`:
   - `idle`: the task becomes awaiting acceptance
   - `permission`: the task is blocked, and you are told to handle it in Paseo
   - `error`: the task is blocked
   - `timeout`: the task stays in progress. Waiting out does not cancel the agent and does not mark the task complete

   If a workflow has since started, a late result goes into dispatch history without changing the task status.
5. Only after a person uses **Accept** on the detail page is the status done. Sending it back returns it to in progress. Editing the title or other properties of a completed task does not reopen it; to reopen it, explicitly select a different status in **Properties** and save.

Use **Close task** in a task's detail and give a reason when you decide not to do it. Closed is not Done: the workflow cannot resume, and unmet downstream dependencies remain blocked. Existing comments, attachments, and links to artifacts remain readable, and attachments or artifact links cannot be added, edited, or deleted from the closed task. The comment feed is read-only. Folio revokes run tokens but does not stop or archive external Paseo Agents. To do the work later, create and link a new task.

## How agents report

See the [API & MCP Reference](docs/api-reference.md) for the full tool catalog, `/api/agent/v1/*` REST quick reference, attachment streaming routes, and deprecated legacy entries.

In **Hosts → Tokens**, enter a name to issue a client token (`desk_`). That name is used to sign the client's actions. The full token is shown only once; revoke it individually if it is lost or no longer trusted.

**Issue client tokens only to clients you fully trust.** Every client token has global admin access through `/api/agent/v1/*` and `POST /api/agent/v1/mcp`, including passing `human_only` stages on your behalf. It cannot read secrets, change owner authentication, or accept or mark a task without a workflow as done. On upgrade, existing client tokens gain the same access without being reissued; revoked tokens stay revoked.

Only `admin` can call `POST /api/agent/v1/tasks/:id/close` or the MCP tool `close_task`. Supply `reason` and, for workflow tasks, `expectedRunId` (explicit `null` when there is no current run).

```bash
FOLIO_BASE_URL=http://127.0.0.1:47321 FOLIO_TOKEN=desk_... npm run mcp
```

The stdin JSON-RPC adapter advertises the tool list returned by `POST /api/agent/v1/mcp`. A stage token (`folio_run_`) advertises only the tools its stage can call, and `add_artifact` does not require `taskId`. Legacy entries (`npm run desk`, stdio legacy discovery fallback, `DESK_URL`/`DESK_TOKEN`, and `/progress`/`/submit`) are deprecated and documented in [API & MCP Reference](docs/api-reference.md#deprecated-legacy-entries).

For single-shot HTTP MCP calls without a background daemon (including on hosts where Folio MCP injection is disabled), use `folio tool`:

```bash
folio tool list [--json]
folio tool info <toolName>
folio tool call <toolName> [<jsonArgs>]
printf '{"taskId":"tsk_...","body":"..."}' | folio tool call add_comment
```

`folio tool` reuses the same credential precedence as `folio attachment` (`FOLIO_BASE_URL` / `FOLIO_TOKEN`, or `~/.config/folio/config.json` / `FOLIO_CONFIG_PATH`; when `FOLIO_TASK_ID` or `FOLIO_STAGE_RUN_ID` is set without `FOLIO_TOKEN`, it reads `baseUrl` and `token` as a pair from the config file), rejects redirects, and redacts known tokens from output. On each `folio tool call`, it reads `FOLIO_TASK_ID` and `FOLIO_STAGE_RUN_ID` from the current process environment and attaches `x-folio-task-id` and `x-folio-stage-run-id` without mutating `args.taskId`. When an admin token calls `add_comment` / `POST /api/agent/v1/tasks/:id/comments` or `add_evidence` / `POST /api/agent/v1/tasks/:id/evidences`:

- Same-task, same-stage calls automatically record the calling `stageRunId` (normalized across confirmed same-session reuse) and default `scope: "stage"` comments to that stage.
- Cross-task calls (context task differs from target `taskId`) and same-task cross-stage comments (`scope: "stage"` targeting another stage) return `400 bad_field` unless `stageRunId` is passed explicitly (`null` for unattributed, or a valid run ID on the target task; `scope: "stage"` with `stageRunId: null` also requires `scopeStageId`).
- External callers without stage context headers or `sourceTaskId` / `sourceStageRunId` stay unattributed (`stageRunId: null`); stage tokens (`folio_run_`) always ignore context headers and return `403 forbidden` on mismatched `stageRunId`, `sourceStageRunId`, or `sourceTaskId`.

When Folio MCP injection is enabled for the host, Folio configures the stage Agent to use HTTP MCP with a one-time `folio_run_` token. External clients are not connected by default; for management, configure the client to use a `desk_` admin token against the same `POST /api/agent/v1/mcp` endpoint.

When Folio MCP injection is disabled for the host, Folio starts the stage Agent with only `FOLIO_TASK_ID` and `FOLIO_STAGE_RUN_ID`, without `FOLIO_BASE_URL`, `FOLIO_TOKEN`, `mcpServers`, or `toolPolicy`. Startup and reused-session continuation prompts use the same concise first-read instruction without injection explanations or credential sermons, and `get_task_context` with `mode: "stage"` omits `rules.authGuidance` while keeping concise `rules.deliveryGuidance`, `rules.rejectGuidance`, `readMore.attachments`, and comment-notification action lines. Each host also has an optional **System prompt** (up to 20,000 characters after trimming; blank clears it) under **Hosts**. Regardless of whether Folio MCP injection is enabled, a non-empty host system prompt is passed to Paseo's native `config.systemPrompt` when creating new stage Agents (omitted when empty). Updating or clearing it affects only newly created stage sessions and never restarts or modifies running or reused sessions.

A newly created stage agent starts with the task ID, title, a first-read instruction, and the current stage prompt. Its first read is `get_task_context` with `mode: "stage"`, or `GET /api/agent/v1/tasks/:id/context?mode=stage`. This returns the current run rules, delivery guidance, any rejection or model-switch handoff, and summary counts without history previews. Because the stage prompt is delivered in the startup or changed continuation message, `mode: "stage"` omits `currentStage.promptTemplate` when it matches the prompt already delivered for that run and marks `promptTemplateInPrompt: true` with `promptTemplateLength`; it still returns the full prompt for external sessions, non-agent stages, runs without a confirmation record, migrated/edited prompts, or when `includeOmitted=true` (or `mode: "full"`) is passed. When the same Agent is reused after a send-back, the continuation includes the current stage prompt only when it changed or has not yet been confirmed for that session, and `mode: "stage"` also omits unchanged `task.description` / `task.acceptanceCriteria` (with `descriptionInSession` / `acceptanceCriteriaInSession` and length metadata) until the task body is edited, a new session is created, or `includeOmitted=true` / `mode: "full"` is requested. `readMore.attachments` is returned only when the task or a linked task has attachments. A stage token may omit `taskId` in MCP and can only select its own `runId`; a preconfigured admin token can read and deliver by task ID even when the host does not inject Folio MCP.

Omitting `mode` returns a view capped at 48 KiB, with omission counts and a `readMore` guide. Use `mode: "full"` for the previous unbounded view, which still previews only the latest 20 comments and runs. Read original comments and run records by ID or page with `get_task_comments` and `get_stage_runs`. `get_linked_task` also defaults to a bounded view and accepts `mode: "full"` to read the complete one-hop view within the same access rules.

A stage with `promptTemplateTruncated: true` has a preview or, under tight budgets, no `promptTemplate` at all. `promptTemplateLength` is the original length in UTF-16 code units; follow `readMore.full` to read the original.

Structured acceptance evidence is opt-in. When a template or stage needs it, an agent can report what it actually verified using `add_evidence` or `POST /api/agent/v1/tasks/:id/evidences`. Provide a `kind` (`diff`, `check`, `review`, or `note`) and `title`, and optionally a result, summary, command, changed files, links to this task’s artifacts or attachments, or checklist coverage by item key or one-based index. A stage token binds evidence to its own open run. The compact first read always returns `evidenceSummary` counts, omits default `rules.evidenceGuidance`, and includes `readMore.evidences` only when evidence exists; fetch the entries with `GET /api/agent/v1/tasks/:id/evidences` or `mode: "full"`.

Evidence keeps the item key, number, result, and note from submission. `criteriaRefs[].currentItemKey` identifies a confirmed match on the current checklist. It is `null` for historical or unconfirmed links; those references stay visible for audit but do not count as current coverage.

In task details, the acceptance checklist stays visible whenever acceptance criteria exist, showing progress and round-recheck hints independently. When a task has no structured evidence, the empty evidence pack and missing-category hints stay hidden; once structured evidence is submitted, the evidence pack appears (and `diff`/`check`/`review` category coverage is tracked whenever any non-`note` evidence exists for the task). Only a signed-in human can tick the acceptance checklist. Checks do not change the original criteria text. A send-back clears the checks and moves earlier evidence into history. If someone sends the task back or edits the criteria while you are checking, reload and review the current list before checking again. An edit preserves checks only where the original row can be identified; indistinguishable duplicate rows may need to be checked again. Missing or failed evidence and unchecked items are reminders on human decisions, not conditions for approval or send-back.

## External events

Create an event source on **External events**. The webhook address on the page is the browser origin (`window.location.origin`), not `FOLIO_AGENT_BASE_URL`. The secret is shown once:

```text
POST https://folio.example.com/api/hooks/events/<sourceId>
X-Folio-Signature-256: sha256=<hmac-sha256 of raw body>
```

`X-Hub-Signature-256` and `Authorization: Bearer <secret>` are also accepted. A bad signature returns 401. A signed-in person can also `POST /api/events/ingest` a normalized event, to try routing. The same external key is merged into the existing task. A rule can set the project, the template, and whether to start the workflow.

Switch to the **Outbound** tab on **External events** (`/events?tab=outbound`) to configure signed outbound task-event webhooks (`schemaVersion: 1` JSON POST signed with `X-Folio-Signature-256`). Target URLs and signing secrets are stored in `secrets.json` (0600) and never echoed in plaintext after creation or rotation. Outbound requests only allow public HTTPS by default and block private networks, metadata addresses, redirects, and self-loops; use a lightweight relay for Feishu, WeCom, or Telegram bots, and set `FOLIO_WEBHOOK_ALLOWED_ORIGINS` for explicit local or private relay origins. Outbound notifications are managed only from the signed-in human workspace (enable a site passphrase before exposing the workspace publicly), and demo mode disables all live outbound calls.

## Environment variables

| Variable | Effect |
| --- | --- |
| `DESK_BIND` / `DESK_PORT` | Listen address and port. Outside a container, `0.0.0.0` is refused. Default `127.0.0.1:47321` |
| `DESK_CONTAINER` | `1` is what allows binding `0.0.0.0` inside a container. Still do not map that port onto the host |
| `DESK_ALLOWED_HOSTS` | Extra Host names. Do not write `*`. Required in compose |
| `DESK_DATA_DIR` | SQLite, passphrase, secrets, and local attachments |
| `DESK_DEMO` | `1` uses the demo database. The directory path must contain `demo` |
| `FOLIO_AGENT_BASE_URL` | Callback root injected into the Paseo agent, for example `https://folio.example.com`. The webhook in the interface is still the browser origin. Required in compose |
| `FOLIO_PASEO_WEB_URL` | Web root used when task detail opens the current Paseo workspace. Default `https://app.paseo.sh`. Only http/https, no userinfo, query, or hash. A trailing `/` is removed |
| `FOLIO_ATTACHMENT_STORAGE` | `local` (default) or `s3`. Compose uses `${FOLIO_ATTACHMENT_STORAGE:-local}`. Change it in `.env` or the shell, or it never enters the container |
| `FOLIO_S3_BUCKET` / `FOLIO_S3_REGION` | Required for S3 |
| `FOLIO_S3_ENDPOINT` / `FOLIO_S3_FORCE_PATH_STYLE` / `FOLIO_S3_PREFIX` | Optional, for an S3-compatible store |
| `FOLIO_S3_ACCESS_KEY_ID` / `FOLIO_S3_SECRET_ACCESS_KEY` | Both set, or both omitted so ambient credentials are used. Do not commit them |
| `FOLIO_METRICS_PORT` | Optional independent Prometheus metrics listener, off by default. It must be a valid port, different from `DESK_PORT`. No listener and no `/metrics` on the main port when unset |
| `FOLIO_METRICS_BIND` | Metrics listener bind address, default `127.0.0.1`. Only loopback is accepted unless `DESK_CONTAINER=1`; container setups must not publish this port to the host |
| `FOLIO_WEBHOOK_ALLOWED_ORIGINS` | Optional comma-separated exact `scheme://host[:port]` origins allowed for local/private outbound webhook relays (no `*`, credentials, paths, queries, or fragments). Metadata blocks, redirects, and self-loops remain blocked |

## Trust boundary

Folio is a single-person tool, bound to loopback by default. Without a site passphrase, anyone who can reach the workspace may read and change its data. Folio warns when it listens beyond loopback without a passphrase, but does not block allowed access. `folio passphrase clear` also warns when the running site listens beyond loopback, even from a shell with different bind settings. A reverse proxy or tunnel can expose a loopback-bound site too: **no warning does not mean the site is private**. Enable a site passphrase or reliable upstream authentication before exposing it.

- A signed-in person can create a time-limited read-only link for one task's stage progress. The link is `/share#<token>`: the token stays in the fragment and is sent only as the `X-Folio-Share-Token` header, never in a query string. Opening it does not require the site passphrase and does not start a `folio_session`. It cannot change the task, see other tasks, or download attachments. Comments and the workflow (stage kind, auto-advance, and the stage instruction text) are included only when chosen at creation, and Folio does not redact that text. The full link is shown once; Folio stores only a hash. `folio passphrase set` keeps unexpired links. `folio passphrase clear` deletes every share link in the same transaction as the passphrase and sessions, and setting a passphrase again does not restore them. Share links exist only while a site passphrase is enabled (demo included).

- Treat any legacy `owner-passphrase.txt` as a secret. Only demo mode still generates that file.
- Anyone with a client token can manage all of Folio and pass human-only stages on your behalf
- The browser keeps only an HttpOnly session cookie. The CSRF token stays in memory after login. Paseo passwords and agent tokens are not stored in `localStorage`
- Mutations need `x-desk-csrf`, and `Origin` must be the same host as the page
- The app refuses to listen on a non-loopback address by default. Container mode only additionally allows `0.0.0.0` inside the container. The request Host must still be loopback unless `DESK_ALLOWED_HOSTS` names a tunnel hostname. A daemon endpoint cannot point at the public internet either
- Logs strip fragments such as `password=`. API responses do not return passwords

The human acceptance routes and the agent routes are separate. Agent routes accept only `Authorization: Bearer`.

`GET /api/tasks/:id` for a person includes `acceptanceAction`, the close action that is available now. `accept_task` is `POST /api/tasks/:id/accept`. `approve_final_stage` is `POST /api/tasks/:id/stages/:stageId/approve`. A workflow task submits the `expectedRunId` from that action, and the server checks it again when it runs. `null` means there is no close action.

Do not open a public issue for a vulnerability. Until a private reporting entry exists, there is no other contact address. See [SECURITY.md](SECURITY.md).

## Data

The SQLite file is `data/desk/desk.sqlite` (`data/demo/desk.sqlite` in demo mode). Projects, tasks, artifacts, activity, connections, observation snapshots, token hashes, and sessions are in it. An observation snapshot remains after disconnect, but the interface marks it stale. It is not shown as a live heartbeat.

`data/` is in `.gitignore`.

## What the tests cover

These tests use a fake Paseo session. They prove the adapter boundary and the state machine. They do not prove that the daemon on your machine is usable right now.

- A task written to SQLite is still there after reopen. Demo data is not written into the daily database
- After an agent submits, the task is awaiting acceptance. An agent calling accept or `done` is rejected. Status and role in the request body are not trusted
- A person setting the status directly to done is also rejected. Acceptance is the only path
- Missing login, missing CSRF, and a non-loopback Host are blocked
- Connection responses contain no password
- Mapping of `idle / permission / error / timeout`
- No send while busy or while a permission is pending. A repeated idempotency key does not send twice. A lost connection is recorded as unknown and is not resent
- After disconnect, running becomes unconfirmed. After reconnect, the catalog is listed again
- The official client config enables reconnect. Sends include `messageId` and `steer`
- Adapter source does not approve permissions and does not import an SDK internal path except `server/paseo/official.ts` (`applyAgentConfig` and `switchAgentProvider` are not on the public client)
- The MCP tool list has no complete or accept tool

## Known gaps

- A turn stores only the `lastMessage` from `waitForFinish`, not the full timeline
- If the view was idle on refresh and the other side starts just before send, this attempt can still go out as `steer`. The busy check happens at the `refresh` before send
- A catalog of about a thousand sessions is truncated. Archive unused sessions in Paseo
- Folio has no organization or billing features and does not make model calls itself

See [CONTRIBUTING.md](CONTRIBUTING.md) for changes.
