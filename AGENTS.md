# AGENTS.md

Project-level instructions for **Folio（案牍）**, a local-first task desk for a human owner and multiple coding agents orchestrated via Paseo.

Global engineering rules live in `~/.omp/agent/AGENTS.md`; this file covers repository-specific architecture, commands, invariants, and verification.

## Tech Stack & Layout

- **Runtime**: Node.js in the lockfile intersection, not every `>=22` release. ESLint 10 requires `^22.13.0` on the 22 line; Vitest 5 accepts `^22.12.0 || ^24.0.0 || >=26.0.0`, so 23 and 25 are out. Use Node 24, or Node `>=22.13 <23`, or Node `>=26`. ESM `"type": "module"`, TypeScript strict mode, `tsx` for server/CLI execution. `package.json` `engines.node` remains `>=22`.
- **Backend**: Hono (`@hono/node-server`), SQLite via `better-sqlite3`, Paseo SDK (`@getpaseo/client@0.20.3`, pinned via `SDK_PIN`), streaming uploads via `busboy`, Local / S3 (`@aws-sdk/client-s3`) attachment storage.
- **Frontend**: React 19, Vite 8, Tailwind CSS v4 (`@tailwindcss/vite`), Radix UI primitives, `lucide-react`, Linear-style UI.
- **Testing**: Vitest 5 (`node` default; UI tests opt into `happy-dom` via file-top `// @vitest-environment happy-dom`).

Directory map:

- `shared/` — Cross-layer types, status/workflow enums, dispatch/liveness/workspace-isolation pure helpers (`@shared/*`).
- `server/` — Composition root (`main.ts`, `open.ts`, `app.ts`), HTTP API (`api/human/*` human routes, `api/agent/*` agent REST + admin/ops helpers + Streamable HTTP MCP split into `mcp.ts` / `mcp-handlers.ts` / `mcp-schemas.ts`, `api/present.ts` DTO presenters, `api/shared/*` shared mountable routes), SQLite store & migrations (`store/index.ts`, `store/migrations/`), secrets/redaction/URL guards (`secrets.ts`, `redact.ts`, `url.ts`, `crypto.ts`).
- `server/domain/` — Core state machines and business logic (`workflow/engine.ts` facade plus its `workflow/*` collaborators, `dispatch.ts`, `events.ts`, `inbox.ts`, `task-history.ts`).
- `server/paseo/` — Paseo SDK adapter (`official.ts`), live bridge & observation state (`bridge.ts`), schedule proxy (`schedule-session.ts`, `schedule-view.ts`), endpoint validation & error explanation (`target.ts`, `explain.ts`, `normalize.ts`, `current-workspace.ts`, `web-url.ts`).
- `server/storage/` — Attachment storage backends (`attachments.ts`) and streaming multipart parser (`multipart.ts`).
- `server/events/` — Pluggable external event adapters (`adapters.ts`), routing rules (`rules.ts`), internal event bus (`bus.ts`).
- `client/src/` — React SPA (`app.tsx`), views (`views/` and `views/detail/`), reusable primitives (`components/ui/`), API client & helpers (`lib/`), stylesheet entry (`styles.css`) and area files (`styles/`). Design tokens live only in `client/src/styles/tokens.css`. Path aliases: `@/*` -> `client/src/*`, `@shared/*` -> `shared/*`.
- `cli/` — site control (`folio.ts`), legacy worker CLI (`desk.ts`), stdio MCP proxy (`mcp.ts`, `mcp-tools.ts`).
- `tests/` — Vitest suites (`*.test.ts`, `*.test.tsx`) + `helpers.ts` (`FakeSession`, `boot`, `login`, `authed`).
- `docs/` — Demo screenshots, design guidelines, and workflow template docs.
- `LICENSE`, `CONTRIBUTING.md`, `SECURITY.md` — MIT license (Folio contributors), contribution, and private vulnerability reporting. No personal contact address.

## Commands

```bash
npm run dev          # Local dev server (DESK_DEV=1, Vite middleware, 127.0.0.1:47321, data/desk)
npm run demo         # Isolated demo mode (data/demo, passphrase "demo-owner", red demo banner)
npm run build        # Build frontend into dist/client
npm start            # Production server serving dist/client
npm run typecheck    # tsc --noEmit (covers client, server, shared, cli, tests)
npm run lint         # eslint .
npm test             # vitest run (file-parallel; workers scale with CPUs, one on 2-core CI)
npm run check        # typecheck && lint && test && build
npx vitest run tests/<file>.test.ts  # Targeted test run
npm run desk -- <args>               # Legacy task_worker CLI
npm run mcp                          # Stdio MCP adapter
```

Note on imports: `server/`, `shared/`, `cli/`, and `tests/` use `.js` extensions in relative/alias TS imports (NodeNext/ESM convention); `client/src/` omits extensions for Vite bundling. Follow the local convention of the directory you edit.

## Non-Negotiable Architecture & Security Invariants

Check the corresponding tests before modifying workflow, Paseo, MCP, attachment, or acceptance behavior. Key invariants enforced across code and tests:

1. **Trust & Auth Boundaries**
   - Loopback-only by default (`127.0.0.1`, `localhost`, `::1`). `DESK_BIND=0.0.0.0` exits unless `DESK_CONTAINER=1`. Extra `Host` names require explicit `DESK_ALLOWED_HOSTS` (never `*`).
   - Human routes use HttpOnly session cookie (`folio_session`) + in-memory `x-desk-csrf` header + same-host `Origin` check. Never store passphrases, Paseo passwords, or agent tokens in `localStorage` or return secrets in API responses.
   - Agent routes (`/api/agent/v1/*`) use `Authorization: Bearer` only. Never trust `role` or `status` from request bodies.
   - Three token scopes:
     - `folio_run_` — single open stage run, minimal tool set (`STAGE_TOOLS` in `shared/agent-tools.ts`, plus stage-gated tools; no `upload_attachment`, no `add_blocker`, no task completion/acceptance).
     - `desk_` (`task_worker`) — assigned tasks only; cannot accept or mark tasks `done`.
     - `desk_` (`admin`) — management REST + MCP; cannot approve `human_only` stages unless issued with `canApproveHumanStages`.
   - Demo data isolation: `DESK_DEMO=1` refuses to start unless `DESK_DATA_DIR` contains a `demo` path segment; never contaminate `data/desk`.

2. **Paseo SDK Boundary**
   - `@getpaseo/client` is pinned to `0.20.3` (`SDK_PIN`). Keep wire-protocol changes covered by `tests/paseo-sdk-contract.test.ts`.
   - **Never approve Paseo tool permissions** from Folio; permission handling stays with the human inside Paseo.
   - Only `server/paseo/official.ts` imports `@getpaseo/client/internal/daemon-client`. `switchAgentModel` needs it because `applyAgentConfig` is absent from the public client, and `switchAgentProvider` is on that same internal client. Do not spread internal SDK imports elsewhere.
   - Do not fabricate live status on disconnect: distinguish transport state, snapshot freshness, and active execution. Unconfirmed dispatches become unknown rather than auto-resent.
   - Timeout is never treated as cancel or completion.

3. **Workflow Engine & Acceptance Rules**
   - Stage kinds are strictly `agent`, `human_only`, and `delay` (no separate `agent_auto`/`agent_human`).
   - An agent turn stopping without delivering moves to `awaiting_delivery` and releases its concurrency slot while continuing observation; ignore mismatched/stale turn receipts.
   - Trailing acceptance: a workflow task whose final non-human stage finishes (`agent` with `autoAdvance: true`, or `delay` expiring) completes directly to `done / completed`. Explicit `human_only` stages and `autoAdvance: false` still pause for human action. Unstaged tasks still require explicit human acceptance (`POST /api/tasks/:id/accept`), never direct status mutation to `done`.
   - Human detail API `acceptanceAction` (`accept_task` | `approve_final_stage` | `null`) is the single source of truth for UI acceptance buttons and carries `expectedRunId` for server re-validation.
   - Workspace isolation (`shared/workspace-isolation.ts`): grouped by `(connectionId, normalized cwd)`. At most one `agent` stage per group owns `isolateWorkspace = true`; subsequent same-group `agent` stages reuse that `workspaceId` (failing explicitly if unresolvable, never silently falling back to project cwd or branching a second worktree).
   - Host MCP injection (`connections.inject_folio_mcp`, default on) controls injecting `mcpServers.folio`, `toolPolicy`, and `FOLIO_TOKEN` into spawned stage agents.
   - Stage prompt `<task-history>` is bounded (recent 20 runs + 20 comments, 200 UTF-16 unit previews); full reads go through read-only `get_task_comments` / `get_stage_runs`.
   - In-task `blockers` records are removed; keep board `blocked` status, `workflow_state=blocked`, and cross-task `task_links(blocks)`.
   - Stage agent task-body editing (`title`, `description`, `acceptanceCriteria`) requires `allow_agent_edit_task` on the stage, an open `folio_run_`, and a non-empty `reason`, and appends a full un-truncated audit comment.

4. **Attachment HTTP data plane**
   - Use direct Agent HTTP for attachment uploads and downloads, without a Folio CLI or local site. See [task attachment routes](README.md#upload-and-download-task-attachments). Upload streams one nonempty `file` part (`busboy`, 25 MiB cap, HTTP 413 `too_large`); download streams raw bytes, including one-hop reads with a stage token. Do not reintroduce JSON/MCP base64 upload.
   - Storage backends: `local` (default) and `s3` (`FOLIO_ATTACHMENT_STORAGE`). Maintain 410 backend-switch protection and persistent pending-delete drain queue.
   - Inside a stage (`FOLIO_TASK_ID` / `FOLIO_STAGE_RUN_ID` present): if `FOLIO_TOKEN` is set, use only `FOLIO_BASE_URL` + `FOLIO_TOKEN`; otherwise use the personal config pair and ignore the stage address and `DESK_*`. Outside stages, prefer `FOLIO_*` to `DESK_*` and read personal config only to fill missing fields. Never read site credentials, guess a local site, retry with a different token, or log bearer credentials.

5. **Database & Migrations**
   - `server/store/index.ts` owns the SQLite connection, migration trigger, transactions, commit listeners, and sub-store assembly; `server/store/migrations/` owns all schema definitions and idempotent startup migrations. Keep migrations safe for existing databases (preserve/archive user data where specified, use transactions for multi-step mutations).

## Refactoring Rules

Structural refactors stay inside these bounds. Names in the freeze list stay put; do not rename or remove them while refactoring.

1. **Safety net first.** Keep `tests/contract-routes.test.ts`, `tests/contract-mcp-tools.test.ts`, and `tests/contract-db-schema.test.ts` green, and keep `npm run check:arch` (`scripts/check-arch.mjs`, already part of `npm run check`) green. Never raise ceilings in `scripts/arch-baseline.json`; only tighten them.
2. **One boundary per change.** Keep structural moves separate from behavior changes. Do not fold permission changes, compatibility removal, or unrelated refactors into a refactor commit.
3. **Migrate callers, then delete.** Move every caller and delete the old implementation in the same change. No long-lived dual implementations or empty forwarding wrappers.
4. **Reversible and isolated.** Work on an isolated branch, pass `npm run check` before merge, and keep the step revertible with `git revert` without a destructive schema rewrite.
5. **No weakened assertions.** Fix the implementation when tests fail. Do not regenerate contract snapshots to hide a refactor diff unless an intentional feature change owns that diff. `CONTRIBUTING.md` states the same rule.

## Contract Freeze List

Do not rename or drop these external contracts during a refactor:

- **Token prefixes:** `desk_` (client bearer; issued scope `admin`); `folio_run_` (one open stage run).
- **Cookie and headers:** `folio_session` (HttpOnly session cookie); `x-desk-csrf`; `x-folio-language`.
- **Runtime env:** `DESK_BIND`, `DESK_PORT` (default `47321`), `DESK_DEV`, `DESK_DEMO`, `DESK_DATA_DIR`, `DESK_CONTAINER`, `DESK_ALLOWED_HOSTS`.
- **Agent/CLI env and legacy aliases:** `FOLIO_BASE_URL` / `DESK_URL`, `FOLIO_TOKEN` / `DESK_TOKEN`, `FOLIO_TASK_ID`, `FOLIO_STAGE_RUN_ID`, `FOLIO_AGENT_BASE_URL`, `FOLIO_CONFIG_PATH`, `FOLIO_HOME`, `FOLIO_PASEO_WEB_URL`, `FOLIO_ATTACHMENT_STORAGE`, `FOLIO_S3_BUCKET`, `FOLIO_S3_REGION`, `FOLIO_S3_ACCESS_KEY_ID`, `FOLIO_S3_SECRET_ACCESS_KEY`, `FOLIO_S3_PREFIX`, `FOLIO_S3_FORCE_PATH_STYLE`, `FOLIO_S3_ENDPOINT`, `FOLIO_INSTALL_PASEO`, `FOLIO_SKIP_PASEO_SETUP`, `FOLIO_NPM_COMMAND`.
- **Data paths:** repo default `data/desk` (`data/demo` in demo mode; CLI default `~/.folio/data`); `desk.sqlite` (`-wal` / `-shm`), `.folio-runtime.sqlite`, `secrets.json`, `attachments/`.
- **Agent API:** `/api/agent/v1/*`, including Streamable HTTP MCP at `/api/agent/v1/mcp`. Existing MCP tool names and per-identity visibility stay locked by the contract tests above.
- **SDK pin:** `SDK_PIN` is `0.20.3` for `@getpaseo/client` and `@getpaseo/protocol`.

## Frontend Guidelines

- Keep screens quiet, dense, and work-focused: restrained semantic colors, fine borders, stable dimensions, no marketing heroes or nested cards.
- Review frontend changes at desktop (`1280px+`) and narrow (`375px` / `768px`) widths.
- Prefer existing primitives in `client/src/components/ui/` (Radix + Tailwind semantic tokens + `lucide-react`) and `client/src/lib/api.ts` (handles CSRF and `ApiError`).
- Copy and UI labels are in concise Chinese matching existing screens (`client/src/lib/labels.ts`).

## Verification & Deployment

- Run targeted tests while iterating (`npx vitest run tests/<suite>.test.ts[x]`).
- Before finishing non-trivial changes, run `npm run check` (`typecheck`, `lint`, full `vitest run`, `vite build`).
- UI changes: add/update `happy-dom` tests (`*.test.tsx`) where appropriate and verify rendered behavior in a real browser when modifying layout/interactions.
- Container deployment uses `Dockerfile` + `docker-compose.yml` on an external Docker network `tunnel` (no host port publishing). `DESK_ALLOWED_HOSTS` must name the tunnel hostname and must not be `*`. Do not commit `.env`, `data/`, or real secrets.
- Do not deploy, push, or touch running Docker containers unless explicitly requested.
