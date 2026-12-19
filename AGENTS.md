# AGENTS.md

Project-level instructions for **Folio（案牍）**, a local-first task desk for a human owner and multiple coding agents orchestrated via Paseo. Global engineering rules live in `~/.omp/agent/AGENTS.md`; this file covers repository-specific architecture, commands, invariants, and verification.

## Tech Stack & Runtime

- **Runtime**: Node.js in the lockfile intersection, not every `>=22` release. ESLint 10 requires `^22.13.0` on the 22 line; Vitest 5 accepts `^22.12.0 || ^24.0.0 || >=26.0.0`, so 23 and 25 are out. Use Node 24, or Node `>=22.13 <23`, or Node `>=26`; `package.json` `engines.node` stays `>=22`. ESM `"type": "module"`, TypeScript strict, `tsx` for server/CLI execution.
- **Backend**: Hono (`@hono/node-server`), SQLite via `better-sqlite3`, Paseo SDK (`@getpaseo/client@0.20.3`, pinned via `SDK_PIN`), streaming uploads via `busboy`, Local / S3 (`@aws-sdk/client-s3`) attachment storage.
- **Frontend**: React 19, Vite 8, Tailwind CSS v4 (`@tailwindcss/vite`), Radix UI primitives, `lucide-react`, Linear-style UI.
- **Testing**: Vitest 5 (`node` default; UI tests opt into `happy-dom` via file-top `// @vitest-environment happy-dom`).
- **Imports**: `server/`, `shared/`, `cli/`, `tests/` use `.js` extensions in relative/alias TS imports; `client/src/` omits them for Vite bundling. Follow the local convention of the directory you edit.

## Layout

`shared/` cross-layer types, vocabulary, error catalog and DTOs (`shared/`). `server/` composition root (`server/main.ts`, `server/open.ts`, `server/app.ts`), HTTP API (`server/api/`), business logic (`server/domain/`), SQLite (`server/store/`), Paseo adapter (`server/paseo/`), attachments (`server/storage/`), external events (`server/events/`). `client/src/` React SPA (`client/src/app.tsx`, `client/src/views/`, `client/src/views/detail/`, `client/src/features/`, `client/src/components/ui/`, `client/src/lib/`, `client/src/styles.css`, `client/src/styles/`). `cli/` site control, legacy worker CLI, stdio MCP. `tests/` Vitest suites + `helpers.ts`. `docs/` screenshots, design guidelines, workflow template docs.

## Commands

```bash
npm run dev          # Local dev server (DESK_DEV=1, Vite middleware, 127.0.0.1:47321, data/desk)
npm run demo         # Isolated demo mode (data/demo, passphrase "demo-owner", red demo banner)
npm run build        # Build frontend into dist/client
npm start            # Production server serving dist/client
npm run typecheck       # tsc --noEmit (client, server, shared, cli, tests)
npm run typecheck:build # tsc -p tsconfig.build.json --noEmit (runtime/build sources only, used in Dockerfile)
npm run lint         # eslint .
npm test             # vitest run (file-parallel)
npm run check:arch   # Architecture gate (scripts/check-arch.mjs)
npm run check        # check:arch && typecheck && lint && test && build
npx vitest run tests/<file>.test.ts  # Targeted test run
npm run desk -- <args>               # Deprecated legacy CLI
npm run mcp                          # Stdio MCP adapter
```

## Where to Edit (改 X 去哪里)

Start from the module README: [workflow](server/domain/workflow/README.md) · [store](server/store/README.md) · [api](server/api/README.md) · [client features](client/src/features/README.md). Every path below exists in this repository.

| 改动 | 先改这些路径 |
| --- | --- |
| 新增/修改任务字段 | `shared/dto/task.ts`, `shared/vocab.ts`, `server/store/tasks.ts`, `server/domain/tasks/factory.ts`, `server/domain/tasks/service.ts`, `server/api/present.ts`, `server/api/human/tasks.ts`, `server/api/agent/rest.ts`, `server/api/agent/mcp-schemas.ts`, `server/api/agent/mcp-handlers.ts` |
| 新增/修改表结构与迁移 | `server/store/migrations/` (DDL + idempotent startup upgrades), `server/store/index.ts` |
| 调整工作流状态机、观察与接管 | `server/domain/workflow/engine.ts` + collaborators, `server/domain/workflow-observations.ts`, `server/domain/ports/paseo.ts` |
| 新增/调整人类接口或共享校验 | `server/api/human/`, `server/http/validate.ts`, `server/api/present.ts` |
| 新增/调整 Agent REST 或 MCP 工具 | `shared/agent-tools.ts`, `server/api/agent/rest.ts`, `server/api/agent/mcp.ts`, `server/api/agent/mcp-schemas.ts`, `server/api/agent/mcp-handlers.ts`, `cli/mcp-tools.ts` |
| 新增/调整错误文案与错误码 | `shared/errors.ts`, `shared/errors/`, `server/errors.ts` |
| 新增/调整服务端环境变量或配置 | `shared/env-contract.ts`, `server/config.ts` |
| 新增/调整页面组件、功能钩子与双语文案 | `client/src/features/`, `client/src/views/`, `client/src/lib/messages.ts`, `client/src/lib/labels.ts` |
| 调整全局设计 Token 与样式分片 | `client/src/styles/tokens.css`, `client/src/styles.css`, `client/src/styles/` |
| 调整 Paseo 适配器或协议契约 | `server/paseo/official.ts`, `server/paseo/bridge.ts`, `server/domain/ports/paseo.ts` |

## Non-Negotiable Architecture & Security Invariants

Check the corresponding tests before modifying workflow, Paseo, MCP, attachment, or acceptance behavior.

1. **Trust & Auth Boundaries**
   - Loopback-only by default (`127.0.0.1`, `localhost`, `::1`). `DESK_BIND=0.0.0.0` exits unless `DESK_CONTAINER=1`. Extra `Host` names require explicit `DESK_ALLOWED_HOSTS` (never `*`).
   - Human routes use HttpOnly session cookie (`folio_session`) + in-memory `x-desk-csrf` header + same-host `Origin` check. Never store passphrases, Paseo passwords, or agent tokens in `localStorage` or return secrets in API responses.
   - Agent routes (`/api/agent/v1/*`) use `Authorization: Bearer` only. Never trust `role` or `status` from request bodies.
   - Two token scopes: `folio_run_` = one open stage run, minimal tool set (`STAGE_TOOLS` in `shared/agent-tools.ts`; no `upload_attachment`, no `add_blocker`, no completion/acceptance); `desk_` (`admin`) = management REST + MCP, cannot approve `human_only` stages unless issued with `canApproveHumanStages`. New issuance rejects legacy scopes with `400 bad_scope`.
   - Demo isolation: `DESK_DEMO=1` refuses to start unless `DESK_DATA_DIR` contains a `demo` path segment; never contaminate `data/desk`.

2. **Paseo SDK Boundary**
   - `@getpaseo/client` is pinned to `0.20.3` (`SDK_PIN`). Keep wire-protocol changes covered by `tests/paseo-sdk-contract.test.ts`.
   - **Never approve Paseo tool permissions** from Folio; permission handling stays with the human inside Paseo.
   - Only `server/paseo/official.ts` imports `@getpaseo/client/internal/daemon-client` (`switchAgentModel`, `switchAgentProvider`); do not spread internal SDK imports.
   - Do not fabricate live status on disconnect: distinguish transport state, snapshot freshness, and active execution. Unconfirmed dispatches become unknown rather than auto-resent. Timeout is never cancel or completion.

3. **Workflow Engine & Acceptance Rules**
   - Stage kinds are strictly `agent`, `human_only`, and `delay` (no `agent_auto`/`agent_human`).
   - An agent turn stopping without delivering moves to `awaiting_delivery` and releases its concurrency slot while continuing observation; ignore mismatched/stale turn receipts.
   - Trailing acceptance: a workflow task whose final non-human stage finishes (`agent` with `autoAdvance: true`, or `delay` expiring) completes directly to `done / completed`. Explicit `human_only` and `autoAdvance: false` still pause. Unstaged tasks require explicit human acceptance (`POST /api/tasks/:id/accept`), never direct status mutation to `done`.
   - Human detail `acceptanceAction` (`accept_task` | `approve_final_stage` | `null`) is the single source of truth for UI acceptance buttons and carries `expectedRunId` for server re-validation.
   - Workspace isolation (`shared/workspace-isolation.ts`): grouped by `(connectionId, normalized cwd)`. At most one `agent` stage per group owns `isolateWorkspace = true`; later same-group `agent` stages reuse that `workspaceId` (fail explicitly, never fall back to project cwd or branch a second worktree).
   - Host MCP injection (`connections.inject_folio_mcp`, default on) controls injecting `mcpServers.folio`, `toolPolicy`, `FOLIO_BASE_URL`, and `FOLIO_TOKEN` into spawned stage agents. When off, spawned stage agents receive only `FOLIO_TASK_ID` and `FOLIO_STAGE_RUN_ID`; prompts and stage context state that no MCP or stage token was injected, direct the agent to a pre-authorized host Folio entry, and forbid reading site credentials, borrowing human sessions or cookies, or issuing temporary admin tokens.
   - Stage prompt `<task-history>` is bounded (recent 20 runs + 20 comments, 200 UTF-16 unit previews); full reads go through read-only `get_task_comments` / `get_stage_runs`.
   - In-task `blockers` records are removed; keep board `blocked`, `workflow_state=blocked`, and cross-task `task_links(blocks)`.
   - Stage agent task-body edits (`title`, `description`, `acceptanceCriteria`) require `allow_agent_edit_task`, an open `folio_run_`, and a non-empty `reason`; append a full un-truncated audit comment.

4. **Attachment HTTP Data Plane**
   - Use direct Agent HTTP for uploads and downloads, without a Folio CLI or local site. See [task attachment routes](README.md#upload-and-download-task-attachments). Upload streams one nonempty `file` part (`busboy`, 25 MiB cap, HTTP 413 `too_large`); download streams raw bytes, including one-hop reads with a stage token. Do not reintroduce JSON/MCP base64 upload.
   - Storage backends: `local` (default) and `s3` (`FOLIO_ATTACHMENT_STORAGE`). Maintain 410 backend-switch protection and the persistent pending-delete drain queue.
   - Inside a stage (`FOLIO_TASK_ID` / `FOLIO_STAGE_RUN_ID` present): if `FOLIO_TOKEN` is set, use only `FOLIO_BASE_URL` + `FOLIO_TOKEN`; otherwise use the personal config pair and ignore the stage address and `DESK_*`. Outside stages, prefer `FOLIO_*` to `DESK_*` and read personal config only to fill missing fields. Never read site credentials, guess a local site, retry with a different token, or log bearer credentials.

5. **Database & Migrations**
   - `server/store/index.ts` owns the SQLite connection, migration trigger, transactions, commit listeners, and sub-store assembly; `server/store/migrations/` owns all schema definitions and idempotent startup migrations. Keep migrations safe for existing databases (preserve/archive user data where specified, use transactions for multi-step mutations).

## Refactoring Rules

1. **Safety net first.** Keep `tests/contract-routes.test.ts`, `tests/contract-mcp-tools.test.ts`, and `tests/contract-db-schema.test.ts` green, and keep `npm run check:arch` (`scripts/check-arch.mjs`) green. Never raise ceilings in `scripts/arch-baseline.json`; only tighten them.
2. **One boundary per change.** Keep structural moves separate from behavior changes; do not fold permission changes, compatibility removal, or unrelated refactors into one commit.
3. **Migrate callers, then delete.** Move every caller and delete the old implementation in the same change. No long-lived dual implementations or empty forwarding wrappers.
4. **Reversible and isolated.** Work on an isolated branch, pass `npm run check` before merge, and keep each step revertible with `git revert` without a destructive schema rewrite.
5. **No weakened assertions.** Fix the implementation when tests fail. Do not regenerate contract snapshots to hide a refactor diff unless an intentional feature change owns that diff. `CONTRIBUTING.md` states the same rule.

## Contract Freeze List

Do not rename or drop these external contracts during a refactor:

- **Token prefixes:** `desk_` (client bearer; issued scope `admin`); `folio_run_` (one open stage run).
- **Cookie and headers:** `folio_session` (HttpOnly session cookie); `x-desk-csrf`; `x-folio-language`.
- **Runtime env:** `DESK_BIND`, `DESK_PORT` (default `47321`), `DESK_DEV`, `DESK_DEMO`, `DESK_DATA_DIR`, `DESK_CONTAINER`, `DESK_ALLOWED_HOSTS`.
- **Agent/CLI env and legacy aliases:** `FOLIO_BASE_URL` / `DESK_URL`, `FOLIO_TOKEN` / `DESK_TOKEN`, `FOLIO_TASK_ID`, `FOLIO_STAGE_RUN_ID`, `FOLIO_AGENT_BASE_URL`, `FOLIO_CONFIG_PATH`, `FOLIO_HOME`, `FOLIO_PASEO_WEB_URL`, `FOLIO_ATTACHMENT_STORAGE`, `FOLIO_S3_BUCKET`, `FOLIO_S3_REGION`, `FOLIO_S3_ACCESS_KEY_ID`, `FOLIO_S3_SECRET_ACCESS_KEY`, `FOLIO_S3_PREFIX`, `FOLIO_S3_FORCE_PATH_STYLE`, `FOLIO_S3_ENDPOINT`, `FOLIO_INSTALL_PASEO`, `FOLIO_SKIP_PASEO_SETUP`, `FOLIO_NPM_COMMAND`.
- **Data paths:** repo default `data/desk` (`data/demo` in demo mode; CLI default `~/.folio/data`); `desk.sqlite` (`-wal` / `-shm`), `.folio-runtime.sqlite`, `secrets.json`, `attachments` (all inside the data directory).
- **Agent API:** `/api/agent/v1/*`, including Streamable HTTP MCP at `/api/agent/v1/mcp`. Existing MCP tool names and per-identity visibility stay locked by the contract tests above.
- **Deprecated legacy entries (keep ≥1 release cycle; remove in a separate task):** `npm run desk`; stdio MCP legacy discovery fallback and the 4 legacy tools; agent CLI `DESK_URL` / `DESK_TOKEN` aliases; `POST /api/agent/v1/tasks/:id/progress` and `/submit`. Not deprecated: `POST /api/agent/v1/tasks/:id/artifacts` and server runtime `DESK_BIND`/`PORT`/`DEV`/`DEMO`/`DATA_DIR`/`CONTAINER`/`ALLOWED_HOSTS`.
- **SDK pin:** `SDK_PIN` is `0.20.3` for `@getpaseo/client` and `@getpaseo/protocol`.

## Frontend Guidelines

- Keep screens quiet, dense, and work-focused: restrained semantic colors, fine borders, stable dimensions, no marketing heroes or nested cards.
- Review frontend changes at desktop (`1280px+`) and narrow (`375px` / `768px`) widths.
- Prefer existing primitives in `client/src/components/ui/` (Radix + Tailwind semantic tokens + `lucide-react`) and `client/src/lib/api.ts` (handles CSRF and `ApiError`).
- Copy and UI labels are concise Chinese matching existing screens (`client/src/lib/labels.ts`); design tokens live only in `client/src/styles/tokens.css`.

## Verification & Deployment

- Run targeted tests while iterating; before finishing non-trivial changes run `npm run check` (`check:arch`, `typecheck`, `lint`, full `vitest run`, `vite build`).
- UI changes: add/update `happy-dom` tests (`*.test.tsx`) and verify rendered behavior in a real browser when modifying layout/interactions.
- Container deployment uses `Dockerfile` + `docker-compose.yml` on external Docker network `tunnel` (no host port publishing). `DESK_ALLOWED_HOSTS` must name the tunnel hostname and must not be `*`. Do not commit `.env`, `data/`, or real secrets.
- Do not deploy, push, or touch running Docker containers unless explicitly requested.