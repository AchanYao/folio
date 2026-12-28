# Setup & Paseo Integration

[简体中文](setup.zh-CN.md) · [Back to README](../README.md) · [Deployment & Configuration](deployment.md)

This guide covers full installation options, local Paseo detection and pairing, daily CLI commands, running alongside another `folio` binary, source development, and workspace basics.

## Prerequisites and Node.js versions

`package.json` declares `engines.node` as `>=22.14.0 <23 || >=24.0.0 <25 || >=26.0.0`, and `.node-version` pins `24`:

- **Node.js 24 (recommended, current LTS)**
- **Node.js 22.14.0+** below 23 (`better-sqlite3` 13 requires Node-API 10; 22.13 is not enough)
- **Node.js 26 or newer**

Node.js 23 and 25 are unsupported. Installing a missing Paseo CLI requires **Node.js 22.16+** on the 22.x line (or 24.x / 26+).

- **macOS, Linux, and WSL2:** Bash, `curl`, `tar`, and Node.js with npm. If `better-sqlite3` needs to build from source, install a C++ toolchain and Python 3 (Xcode Command Line Tools on macOS; `python3`, `make`, and `g++` on Linux).
- **Native Windows:** Windows 10 1809+ or Windows 11 (x64 or arm64), PowerShell 5.1 or 7+, and Node.js with npm.
- **CLI-only mode (`FOLIO_CLI_ONLY=1`):** Requires only Node.js (matching `engines.node` above); skips npm, native SQLite/Windows modules, the frontend build, and local Paseo setup.

## macOS, Linux, and WSL2

```bash
curl -fsSL https://raw.githubusercontent.com/AchanYao/folio/main/scripts/install.sh | bash
```

To install only the zero-dependency remote CLI (`folio tool`, `folio attachment`, `--version`, `--help`) without `node_modules`, native builds, frontend builds, or Paseo checks:

```bash
curl -fsSL https://raw.githubusercontent.com/AchanYao/folio/main/scripts/install.sh | FOLIO_CLI_ONLY=1 bash
```

- **CLI-only mode:** Only the exact value `FOLIO_CLI_ONLY=1` enables it; it installs only `package.json`, `cli/folio.mjs`, and `cli/folio`, ignores `FOLIO_INSTALL_PASEO=1`, and prints full-install guidance when local-site commands (`start`, `status`, `stop`, `passphrase`) are called. Rerun the installer without `FOLIO_CLI_ONLY` to switch to a full local site install (and vice versa).
- **Version pinning:** Defaults to the latest published [GitHub Release](https://github.com/AchanYao/folio/releases) (falling back to `main` if none is published yet). Set `FOLIO_VERSION=v1.0.0` (or `1.0.0`) to pin a release tag (fails without fallback if the tag does not exist), or set `FOLIO_REF` / `FOLIO_ARCHIVE_URL` to install from a branch or archive URL.
- **Paths and upgrades:** Builds Folio under `~/.local/share/folio` (`$XDG_DATA_HOME/folio` if set) and links `folio` into `~/.local/bin` (`FOLIO_BIN_DIR`). If there is no conflict and the directory is not on `PATH`, the installer prints how to append it in the current shell without editing shell profiles. Rerun the installer to upgrade or reinstall without deleting user data; stop and start the running site to load the new version.
- **Local Paseo detection:** After installing Folio, the script checks for an existing Paseo without executing any binary it finds:
  - an executable `paseo` on `PATH` (WSL2 skips Windows `drvfs` or `9p`/`drvfs` mounts, so a Windows Paseo is not treated as installed inside WSL);
  - `~/.local/bin/paseo` and a global npm `paseo`;
  - a complete Desktop install (`/Applications/Paseo.app` or `~/Applications/Paseo.app` on macOS; `/opt/Paseo` or `/usr/bin/Paseo` on Linux).
  Any existing install (running or stopped) is left unchanged, even with `FOLIO_INSTALL_PASEO=1`. A partial install or nonempty Paseo home (`~/.paseo`, or `PASEO_HOME` when set) is not treated as absence: the installer exits nonzero with `paseo-detect`, asks nothing, installs nothing, and leaves Folio in place.
- **Optional Paseo CLI install:** When absence is confirmed, the installer prompts on `/dev/tty` (default **No**) before running `npm install -g @getpaseo/cli`. Answer `y` or `yes` to install; empty input, `n`, `no`, any other text, or EOF skips and exits `0`. A piped installer (`curl ... | bash`) or redirected stdin is not an answer. With no controlling terminal, it does not wait or install unless `FOLIO_INSTALL_PASEO=1` (the only non-interactive yes, applied only after absence is confirmed; `0`, `true`, and `yes` do not count). `FOLIO_SKIP_PASEO_SETUP=1` skips detection, the prompt, and installation, and wins over `FOLIO_INSTALL_PASEO=1`. The Node.js 22.16+ floor is checked only when the CLI install is about to run. Failures exit nonzero naming `paseo-detect` or `paseo-install`, hide raw npm output, and leave Folio installed. Ctrl+C installs nothing and exits nonzero. The installer never starts or reconfigures Paseo, edits shell profiles, or adds a Folio host. If npm's global bin directory is not on `PATH`, follow the printed hint.
- **Connect manually:** Open Paseo Desktop or run `paseo daemon start`. After `folio start`, sign in and open **Hosts → Add host**. Enter the daemon's loopback WebSocket URL and click **Test connection**.

## Native Windows

`better-sqlite3` ships Windows x64/arm64 prebuilds. If the prebuild fails, try Node.js 24 of the matching architecture first. The one-line installer does not compile SQLite; installing build tools and rerunning it does not change that.

For a manual source build, install Visual Studio C++ Build Tools (Desktop development with C++) and Python 3, then run from a Folio checkout (this does not update a one-line installation):

```powershell
npm ci --include=dev --ignore-scripts
npm exec --package=node-gyp -- node-gyp rebuild --directory node_modules/better-sqlite3 --force_build=1
npm run build
npm start
```

In PowerShell, run as your normal Windows user:

```powershell
irm https://raw.githubusercontent.com/AchanYao/folio/main/scripts/install.ps1 | iex
```

To install only the zero-dependency remote CLI (`folio tool`, `folio attachment`, `--version`, `--help`) without npm, `node_modules`, native builds, frontend builds, or Paseo checks:

```powershell
$env:FOLIO_CLI_ONLY='1'; irm https://raw.githubusercontent.com/AchanYao/folio/main/scripts/install.ps1 | iex
```

- **CLI-only mode:** Only the exact value `FOLIO_CLI_ONLY=1` enables it; it stages only `package.json`, `cli\folio.mjs`, and `cli\windows-launch.mjs`, keeps the same `folio.cmd` conflict and `HKCU` user `PATH` rules, and ignores `FOLIO_INSTALL_PASEO=1`. Clear `FOLIO_CLI_ONLY` and rerun the installer to switch to a full local site install.
- **Paths and upgrades:** Defaults to the latest published [GitHub Release](https://github.com/AchanYao/folio/releases) (falling back to `main` if none is published yet) and honors `FOLIO_VERSION`, `FOLIO_REF`, and `FOLIO_ARCHIVE_URL`. Builds under `%LOCALAPPDATA%\Folio` (`FOLIO_INSTALL_DIR`), with `folio.cmd` in `%LOCALAPPDATA%\Folio\bin` (`FOLIO_BIN_DIR`). Appends only to the current **user** `PATH` (never machine `PATH` or a shell profile); open a new terminal from Start or use the printed PowerShell/cmd hint. Set `FOLIO_SKIP_USER_PATH=1` to skip the write.
- **Data directory:** Daily data lives in `%USERPROFILE%\.folio\data`, independent of the installation. `--data-dir` overrides `DESK_DATA_DIR`, which overrides `FOLIO_HOME\data`. Use a private local NTFS directory for overrides; the CLI refuses unsafe ACLs instead of modifying existing permissions. Rerun the installer to upgrade or reinstall: a running site keeps using the old release until `folio stop` and `folio start`, and database, passphrase, connections, and attachments are preserved.
- **Local Paseo detection:** Checks `PATH`, the npm global prefix, known Desktop locations and uninstall entries, and local Paseo homes (`%USERPROFILE%\.paseo` and `PASEO_HOME` if set) without executing any binary it finds. Existing Desktop or CLI installs (running or stopped) are left unchanged even when `FOLIO_INSTALL_PASEO=1`. A partial install or home trace (for example, a damaged `paseo.pid`) exits nonzero with `paseo-detect`, asks nothing, and leaves Folio installed. When absence is confirmed, it prompts on the real console (`CONIN$` / `CONOUT$`, default **No**) before `npm install -g @getpaseo/cli`. Answer `y` or `yes`; empty input, `n`, `no`, other text, or EOF skips and exits `0`. Piped input (`irm ... | iex` or `echo y |`) is not an answer. With no console, it does not wait or install unless `FOLIO_INSTALL_PASEO=1` (only non-interactive yes, after absence is confirmed). `FOLIO_SKIP_PASEO_SETUP=1` skips everything and wins over `FOLIO_INSTALL_PASEO=1`. Node.js 22.16+ (on 22.x), 24.x, or 26+ is checked only when installing. Failures exit nonzero naming `paseo-detect` or `paseo-install`, hide raw npm output, and leave Folio installed. Ctrl+C installs nothing and exits nonzero. It never starts or reconfigures Paseo or adds a Folio host. Follow the printed hint if npm's global directory is not on `PATH`.
- **Connect manually:** Open Paseo Desktop or run `paseo daemon start`. After `folio start`, sign in and open **Hosts → Add host**. Enter the daemon's actual loopback WebSocket URL (for example, `ws://127.0.0.1:6767/ws` if that is its configured listener) and click **Test connection**. Enter a daemon password only in the separate password field. If the test fails, verify that Paseo is running, check the port and password, and use a loopback TCP listener rather than a named pipe alone.

## Connecting to Paseo

The [Folio Agent Skill](../skills/folio/SKILL.md) is maintained with the product and can be used outside the source checkout. Neither the site installer nor the CLI-only installer changes globally installed Skills.

| | Demo (`npm run demo`) | Daily database with real Paseo |
| --- | --- | --- |
| Data | `data/demo` | `data/desk`, or `DESK_DATA_DIR` |
| Passphrase | Fixed `demo-owner` | Unset by default; optional via `folio passphrase` |
| Page | Demo banner, empty agent catalog | No demo banner |
| Daemon | Not connected, no invented sessions | Connects to your own Paseo daemon |

The documented local endpoint is `ws://127.0.0.1:6767/ws` (<https://paseo.sh/docs/sdk> and notes for `@getpaseo/client@0.22.4`). Port and password depend on that machine; the official CLI starts with `npx @getpaseo/cli`.

For other devices, Folio uses Paseo relay. Pairing-link parsing and the relay WebSocket address use `@getpaseo/protocol@0.22.4` (`parseConnectionOfferFromUrl`, `parseRelayConnectionUri`, and `buildRelayWebSocketUrl`), passing `e2ee.daemonPublicKeyB64` to `createPaseoClient`.

1. Confirm your Paseo daemon is listening. Note its port and password if customized.
2. Start Folio and sign in to the daily database (not demo mode).
3. Open **Hosts** and add a connection:
   - **This machine:** `ws://` or `wss://`, host `127.0.0.1`, `localhost`, or `::1`, path ending in `/ws`. Do not put the password in the URL.
   - **Another device:** Enable relay there first (`paseo daemon pair`, or **Enable relay** under the desktop "Pair device" control) and paste the full pairing link. `relay://host:port/session?key=...` is also accepted. Folio uses the embedded public key for end-to-end encryption and never switches to a direct public address.
4. **Test connection** confirms only that a probe read the catalog; long-lived observation has not started.
5. Click **Connect** to start live observation via `client.agents.list` and subsequent `agent_update` events.

**Three-layer connection status:**

- **Transport:** `idle` / `connecting` / `connected` / `disconnected` / `disposed`
- **Snapshot:** live, or a stale snapshot left from the last observation
- **Execution:** `running` with an `activeTurn` is actual execution. After a disconnect, a previous running state becomes **Stale snapshot; execution unconfirmed** — never a healthy heartbeat.

The public `PaseoClient` does not expose the daemon version; connecting confirms only the `@getpaseo/client@0.22.4` handshake. Connection errors distinguish refused address, authentication failure, missing SDK capability, and handshake timeout (with a redacted SDK error excerpt when capabilities are missing or the host needs updating).

After a disconnect, SDK `reconnect.enabled` reconnects and lists the catalog again. A waited turn that lost its result is recorded as **Result unknown; not resent** and is never automatically resent; on process restart, an unconfirmed dispatch becomes unknown the same way.

You can save multiple named connections (one per device). Daemon passwords and relay pairing keys are stored per connection in `secrets.json` and never returned to the browser. Editing an endpoint or pairing key clears that connection's old snapshot. Clearing the password does not delete the pairing key.

## Daily CLI and passphrases

From any directory:

```bash
folio start
folio status
folio stop
```

- `folio start` runs in the background at <http://127.0.0.1:47321> by default. A fresh site has no passphrase; open the printed URL to enter the workspace. Upgrades keep any existing passphrase, even if a legacy `owner-passphrase.txt` is missing.
- `folio status` exits with code `1` if the site is not running.
- `folio stop` shuts down the managed instance via a private local socket or an authenticated Windows named pipe. If the site is starting or unresponsive, it reports an error rather than force-killing a PID; retry after startup or check the printed log path.
- **Flags and precedence:** `--port 47322`, `--host` (loopback address), `--foreground` (`-f`, runs until Ctrl+C), and `--data-dir`. These override `DESK_PORT`, `DESK_BIND`, and `DESK_DATA_DIR` respectively; `FOLIO_HOME` changes the default to `$FOLIO_HOME/data`. Pass the same `--data-dir` to `status` and `stop` (or keep `DESK_DATA_DIR` set). Only one CLI-managed instance may use a data directory, and a busy port errors without stopping the existing service.
- **Passphrases:** Run `folio passphrase set`, `folio passphrase clear`, or `folio passphrase status` (with the same `--data-dir` if customized). `set` prompts twice without echo; for automation, pipe one line from a secret source via `--stdin`, never via command arguments. Changes take effect without restart, end all browser sessions, remove any legacy `owner-passphrase.txt`, and never write plaintext passphrases.
- **Version checks:** Check published versions on [GitHub Releases](https://github.com/AchanYao/folio/releases), or inspect the running version with `folio --version`, `GET /health`, `GET /api/meta`, or **Settings → About**.

## Coexisting with another `folio`

- If the target command directory holds an unmanaged command, the installer refuses to overwrite it. Set `FOLIO_BIN_DIR` to a separate directory and rerun the installer.
- If another `folio` is on `PATH`, the installer reports the conflicting path and the full path to this installation. Check resolution with `which -a folio` (macOS/Linux), `Get-Command folio -All` (PowerShell), or `where.exe folio` (cmd). The installer never reorders `PATH` or executes the other command.
- The PyPI package `folio-cli` also uses `~/.folio` and `FOLIO_HOME`. Give the two tools separate data directories by passing `--data-dir` consistently to `start`, `status`, and `stop`, or by setting `DESK_DATA_DIR` or a separate `FOLIO_HOME`.
- The npm package name `folio` is already taken. This repository sets `private: true` only to block accidental npm publishing; it remains [MIT](https://github.com/AchanYao/folio/blob/main/LICENSE) licensed. Each dependency keeps its own license, and deployment images must retain those third-party licenses.

## Source development and demo

Run the isolated demo (no real Paseo, never writes the daily database):

```bash
npm ci
npm run demo
```

Open <http://127.0.0.1:47321> and sign in with passphrase `demo-owner`.

- Data lives in `data/demo`, separate from `data/desk`. `DESK_DEMO=1` refuses to start if the path does not contain a `demo` segment.
- The top banner reads: **Demo data · Not connected to Paseo · Your regular database is not used**.
- Two sample projects are seeded (one mentions X and Douyin purely as readable board examples, not product logic). Names, links, and tasks are seed data, and the demo passphrase is separate from any daily site passphrase.
- The agent catalog stays empty until you connect a real Paseo; an empty catalog is not a heartbeat.

Run daily local mode from source:

```bash
npm run dev
```

Listens on `127.0.0.1:47321` with data in `data/desk` and no demo banner. Manage its passphrase from source with `npx tsx cli/folio.ts passphrase set --data-dir data/desk` (`clear` and `status` take the same flag). Paseo passwords are stored separately in `data/desk/secrets.json` and never returned to the browser.

Without the Vite dev server:

```bash
npm run build
npm start
```

Without `DESK_CONTAINER=1`, `DESK_BIND=0.0.0.0` exits immediately. Run the full verification suite with:

```bash
npm run check
```

The order is architecture check, typecheck, lint, tests, and frontend build. See [CONTRIBUTING.md](../CONTRIBUTING.md) for contributor rules and layout checks.

## Using the workspace

- **Language:** Switch between English and Simplified Chinese via **Language** at the bottom of the desktop sidebar (or inside **Manage** on narrow screens). The sign-in page uses the saved browser choice, falls back to browser language preferences, and defaults to English. All workspace chrome and notifications follow this choice; task content and recorded activity stay in their original language. If the front end is not built, the 503 page follows browser preferences.
- **Appearance and sidebar:** Use the moon/sun button next to **Language** to switch dark and light mode (saved in the browser and applied to sign-in; otherwise follows system appearance). On desktop, use the button next to **Folio** to collapse the sidebar into icons (remembered across sign-out); narrow screens keep the bottom navigation.
- **First-run guide:** Appears on **Overview** only when you have no project of your own and this browser has not finished or skipped it. It checks for an online Paseo host, then creates and starts a setup task. Skip hides it; **New project**, **New task**, and the setup button in the project section stay available.
- **Links, motion, and task details:** Bookmark or share any main page or task detail URL (keeping the destination across sign-in and refresh; filters and detail tabs are excluded). Turn on Reduce Motion in system settings to skip short transitions (theme switches and closing dialogs/search are immediate either way). Read a task's description and acceptance criteria directly in detail view (beside actions on wide screens, below on narrow screens); edit them under **Properties → Edit properties**.
- **Dependencies, Finished column, and inbox:** In **Links**, choose **Blocked by** or **Blocks** to wait on a prerequisite stage or whole task (either side can edit the unlock condition; linking does not start an unstarted task). Use **Only tasks waiting on dependencies** in Board or List. The board's **Finished** column combines done and closed tasks, shows the combined count, previews the five most recently finished, and opens full history via **View all** (keeping other filters). **Overview → Needs your attention** shows wait duration, waiting stage/session, send-back risk, and downstream impact, sortable by **Priority**, **Longest wait**, or **Most blocked** (also reachable from **Needs you (N)** on Board/List toolbars).
