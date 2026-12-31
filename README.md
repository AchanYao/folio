<div align="center">

<img src="client/public/pwa-icon-192.png" alt="Folio logo" width="72" height="72" />

# Folio

**Local-first task desk for a person and multiple coding agents.**

[![Release](https://img.shields.io/github/v/release/AchanYao/folio?style=flat-square&color=5e6ad2)](https://github.com/AchanYao/folio/releases)
[![CI](https://img.shields.io/github/actions/workflow/status/AchanYao/folio/check.yml?branch=main&style=flat-square&label=CI)](https://github.com/AchanYao/folio/actions)
[![Node](https://img.shields.io/badge/node-22.14%2B%20%7C%2024%20LTS%20%7C%2026%2B-339933?style=flat-square)](docs/setup.md#prerequisites-and-nodejs-versions)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue?style=flat-square)](LICENSE)

[简体中文](README.zh-CN.md) · [Setup](docs/setup.md) · [Deployment](docs/deployment.md) · [Workflows](docs/workflow-templates.md) · [API & MCP](docs/api-reference.md) · [Releases](https://github.com/AchanYao/folio/releases)

</div>

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/screenshots/demo-overview-dark.png" />
  <source media="(prefers-color-scheme: light)" srcset="docs/screenshots/demo-overview.png" />
  <img alt="Folio Overview showing the Needs your attention inbox, task counters, projects, and demo banner" src="docs/screenshots/demo-overview.png" />
</picture>

## Why Folio

Folio brings work from local coding agents into one reviewable task board driven by explicit workflows of `agent`, `human_only`, and `delay` stages.

- **Not a chat window or model runner.** Folio orchestrates tasks, snapshots, and reviews while your Paseo daemon runs the actual agents.
- **Never auto-approves tool permissions.** Automation, workflows, MCP, and API tokens have zero path to approve Paseo permissions. Optional human-only in-app approval is off by default and requires a real site passphrase, explicit per-host opt-in, strict same-origin browser session, one-time confirmation (500ms hold for high-risk actions), and audit logging.
- **Never fakes status on disconnect.** Timeouts are neither cancels nor completions, and disconnected hosts show stale snapshots as unconfirmed.
- **Never silently resends work.** Unconfirmed dispatches stay unknown until you verify them in Paseo.

## Key Capabilities

| Capability | What it does |
| --- | --- |
| **Workflows & Worktrees** | Linear multi-stage templates snapshotted at start, parallel worktree isolation with reuse, stage-agent reuse, send-back thresholds, and auto-archival ([Workflow rules](docs/workflow-templates.md)). |
| **Roles & Task Types** | Reusable global roles injected via Paseo `systemPrompt` and single-select task types across projects, filters, and templates. |
| **Structured Reviews & Inbox** | **Needs your attention** inbox sorted by priority, wait time, or downstream impact, plus human acceptance checklists and opt-in evidence packs. |
| **Paseo Multi-Host Control** | Save multiple local WebSocket or E2E-encrypted relay connections with three-layer live status (transport, snapshot, execution). |
| **MCP, `folio tool` & Webhooks** | HTTP/stdio MCP, single-shot `folio tool`, fine-grained API token permissions (incl. delegated ordinary session task subscriptions `session_watches:write`), 25 MiB streaming HTTP attachments, inbound/GitHub webhooks, and signed outbound notifications ([API & MCP](docs/api-reference.md)). |
| **Local-First & Bilingual UI** | Loopback-only SQLite by default, English and Simplified Chinese interface, light/dark themes, collapsible sidebar, and bookmarkable URLs. |

## Quick Start

**macOS, Linux, and WSL2** (requires Node.js 24 LTS, or 22.14+ / 26+):

```bash
curl -fsSL https://raw.githubusercontent.com/AchanYao/folio/main/scripts/install.sh | bash
```

**Native Windows** (PowerShell 5.1 or 7+):

```powershell
irm https://raw.githubusercontent.com/AchanYao/folio/main/scripts/install.ps1 | iex
```

Start, check, and stop the daily site (`http://127.0.0.1:47321`):

```bash
folio start
folio status
folio stop
```

Try the isolated demo from source (passphrase `demo-owner`, no Paseo required, never touches daily data):

```bash
npm ci && npm run demo
```

See [Setup & Paseo Integration](docs/setup.md) for CLI-only remote installation (`FOLIO_CLI_ONLY=1`), version pinning, manual SQLite builds, local Paseo detection, relay pairing, passphrases, and coexisting with another `folio` binary.

## How It Works

```mermaid
flowchart LR
  T["Task (Backlog)"] --> A["Agent Stage<br/>(Worktree · MCP / folio tool)"]
  A --> G{"Human Gate /<br/>Review Brief"}
  G -- "Send back<br/>(bounded count)" --> A
  G -- "Approve" --> D["Done & Auto-Archive"]
  A -. "autoAdvance: true<br/>(final stage)" .-> D
```

Every task snapshots its workflow when started. Delivered stages remain immutable history, comments are append-only with `@stage` notifications, and acceptance checklists stay separate from optional structured evidence.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/screenshots/demo-task-dark.png" />
  <source media="(prefers-color-scheme: light)" srcset="docs/screenshots/demo-task.png" />
  <img alt="Folio task detail view stopped at human acceptance with checklist, delivery summary, and accept/send-back controls" src="docs/screenshots/demo-task.png" />
</picture>

## Documentation

| Guide | Audience |
| --- | --- |
| [Setup & Paseo Integration](docs/setup.md) · [中文](docs/setup.zh-CN.md) | Install options, Node.js versions, Paseo detection & relay pairing, CLI commands, source dev, and workspace basics. |
| [Deployment, Configuration & Security](docs/deployment.md) · [中文](docs/deployment.zh-CN.md) | Docker Compose (`tunnel` network, no host ports), env vars, trust boundary, share links, SQLite storage, and known boundaries. |
| [Workflow Template Rules](docs/workflow-templates.md) · [中文](docs/workflow-templates.zh-CN.md) | Snapshots, migrations, send-back limits, auto-archive, reuse, worktrees, delays, comments, closing, and legacy dispatch. |
| [API & MCP Reference](docs/api-reference.md) · [中文](docs/api-reference.zh-CN.md) | Auth, health, MCP tools, `/api/agent/v1/*` REST, `folio tool`, context budgets, streaming attachments, webhooks, and deprecations. |
| [CONTRIBUTING.md](CONTRIBUTING.md) · [SECURITY.md](SECURITY.md) | Development workflow, layout checks, and vulnerability reporting policy. |

## Security & Boundaries

- **Loopback by default:** Binds `127.0.0.1:47321`; non-loopback binds refuse to start outside container mode, and `DESK_ALLOWED_HOSTS` forbids `*`.
- **Passphrase & share links:** Fresh daily sites start without a passphrase — enable one via `folio passphrase set` (or upstream auth) before exposing via a proxy or tunnel. Read-only `/share#<token>` links require an enabled passphrase.
- **Gated human-only permission proxy:** Automation, workflows, MCP, and all `folio_run_`/`desk_` tokens can never approve Paseo tool permissions, and Folio never stores Paseo passwords or tokens in `localStorage`. In-app human permission forwarding is disabled by default (blocked in passwordless and demo modes) and requires explicit per-host opt-in, strict non-empty same-origin human cookies + CSRF, single-use WYSIWYS challenges with 500ms high-risk hold, and audit logs. Note: browser Origin and API isolation do not defend against same-user local processes that already have shell or data-directory read access; isolate Folio's data directory and Paseo credentials from untrusted agent environments.
- **Client tokens are admin:** Issue `desk_` tokens only to fully trusted clients; they can manage Folio globally and approve `human_only` stages.
- **Single-person scope:** No organization, multi-tenant, or billing features, and Folio makes no model calls itself. See [SECURITY.md](SECURITY.md) before reporting vulnerabilities.

## License

[MIT](LICENSE) — Copyright (c) 2026 Folio contributors.
See [CONTRIBUTING.md](CONTRIBUTING.md) to contribute.
