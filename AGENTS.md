# AGENTS.md

Repo constraints and pointers for **Folio（案牍）** (global rules: agent's global `AGENTS.md`).

## Runtime & Commands

- **Node**: `24`, `>=22.14 <23` (`better-sqlite3` 13 needs Node-API 10), or `>=26`; not `23`/`25`.
- **Imports**: `.js` extensions in `server/`, `shared/`, `cli/`, `tests/`; omit in `client/src/`.
- **Checks**: `npx vitest run <file>`, `npm run check:hygiene`, `npm run check:arch`; finish non-trivial changes with `npm run check` (scripts in [package.json](package.json)). Optional local private rules live in ignored `.folio-hygiene.local.json`, `~/.folio/hygiene-private.json`, or `FOLIO_HYGIENE_LOCAL_RULES` (never commit private terms).

## Where to Edit

- **Modules**: [workflow](server/domain/workflow/README.md) · [store](server/store/README.md) · [api](server/api/README.md) · [client](client/src/features/README.md)
- **Sources**: [package.json](package.json) · [CONTRIBUTING.md](CONTRIBUTING.md) · [env-contract](shared/env-contract.ts) · [config](server/config.ts) · [.env.example](.env.example) · [agent-tools](shared/agent-tools.ts) · [errors](shared/errors.ts) · [arch-baseline](scripts/arch-baseline.json)
- **UI & deploy**: [DESIGN](docs/DESIGN.md) · [ui-checklist](docs/ui-review-checklist.md) · [tokens.css](client/src/styles/tokens.css) · [Dockerfile](Dockerfile) · [compose](docker-compose.yml)

## Non-Negotiable Invariants

1. **Trust & Auth**
   - Loopback default (`DESK_BIND=0.0.0.0` needs `DESK_CONTAINER=1`; `DESK_ALLOWED_HOSTS` forbids `*`).
   - Human routes: HttpOnly `folio_session` + `x-desk-csrf` + same-host `Origin`. Agent routes (`/api/agent/v1/*`): `Authorization: Bearer` only. Never store/return secrets (`localStorage`/API) or trust body `role`/`status`.
   - Scopes: `folio_run_` = one open run (`STAGE_TOOLS`); `desk_` = `admin` (`human_only` approval needs `canApproveHumanStages`). `DESK_DEMO=1` requires `demo` in `DESK_DATA_DIR`.

2. **Paseo SDK**
   - `@getpaseo/client` + `@getpaseo/protocol` pinned to `0.22.4` (`SDK_PIN`, `tests/paseo-sdk-contract.test.ts`); only `server/paseo/official.ts` imports `@getpaseo/client/internal/daemon-client`.
   - **Never auto-approve Paseo tool permissions** from automation, workflows, drivers, MCP, or any agent/client token (`folio_run_`/`desk_`). Human-only in-app forwarding is permitted strictly when all five gates hold: (G1) real non-demo site passphrase enabled; (G2) host `connections.allow_human_permission_proxy = 1` (default `0`, reset to `0` on retarget); (G3) human `folio_session` + `x-desk-csrf` + non-empty same-origin `Origin`; (G4) single-use in-memory WYSIWYS challenge bound to HMAC raw-request fingerprint, provider whitelist single-shot mapping (no `updatedPermissions`/`updatedInput`/persistent actions), 500ms hold on high-risk allow, and redacted audit; (G5) `respondToPermission(` isolated exclusively inside `server/paseo/human-permission-transport.ts` (enforced by `check:arch`). Threat-model honesty: G3/G5 defend browser cross-origin and network/API/MCP boundaries, not same-user local processes with shell or Folio data-directory read access (which already can read Paseo secrets directly); isolate Folio data and Paseo credentials from agent execution environments.
   - Never fabricate live status on disconnect, auto-resend unconfirmed dispatches, or treat timeout as cancel/completion.

3. **Workflow & Acceptance**
   - Kinds: `agent | human_only | delay`. Stop without delivery → `awaiting_delivery` (releases project slot and anonymous stage limit, keeps explicit `concurrencyKey` locked until resolved, ignores stale receipts).
   - Trailing `agent` (`autoAdvance: true`) / `delay` → `done / completed`; `human_only` / `autoAdvance: false` pause; unstaged tasks need `POST /api/tasks/:id/accept`. UI acceptance uses `acceptanceAction` + `expectedRunId`.
   - Workspace isolation (`shared/workspace-isolation.ts`): per `(connectionId, cwd)` at most one `isolateWorkspace = true`; later stages reuse it or fail (no cwd fallback or 2nd worktree).
   - `connections.inject_folio_mcp` off: inject only `FOLIO_TASK_ID` + `FOLIO_STAGE_RUN_ID` (no `FOLIO_BASE_URL`/`FOLIO_TOKEN`/`mcpServers`/`toolPolicy`); startup/reuse prompts and `mode: "stage"` stay concise with no auth guidance sermon. Host `connections.system_prompt` (optional, trimmed ≤20,000 chars) passes through to Paseo native `config.systemPrompt` for new stage agents regardless of MCP injection (omitted when empty; never restarts running sessions).
   - `<task-history>` bounded (20 runs/comments, 200 UTF-16 units); full reads via `get_task_comments`/`get_stage_runs`.
   - Stage task-body edits require `allow_agent_edit_task`, open `folio_run_`, non-empty `reason`, and full audit comment. No in-task `blockers`; keep `task_links(blocks)`.

4. **Attachments HTTP Data Plane**
   - Direct Agent HTTP streaming ([API Reference](docs/api-reference.md#streaming-task-attachments)), no CLI/local site: `busboy` 25 MiB (`413 too_large`), raw-byte downloads, no JSON/MCP base64 upload.
   - `local`/`s3` keep 410 switch protection and pending-delete queue. Credential precedence: `shared/env-contract.ts`; never read site credentials, guess local site, retry with another token, or log bearer tokens.

5. **DB, Contracts, UI & Containers**
   - DDL/idempotent migrations only in `server/store/migrations/` (preserve data, no skip table, transactional multi-step mutations). Historical `001`–`021` and `001-base-schema.ts` are frozen; add new migrations only as `YYYYMMDDHHMMSS-<slug>.ts` exporting `const migration: IncrementalMigration` (auto-discovered in ASCII order; never edit `index.ts` or add `022+`).
   - **Never raise `scripts/arch-baseline.json` ceilings** or weaken `tests/contract-{routes,mcp-tools,db-schema}.test.ts`. DB schema contracts live per-table under `tests/contracts/db-schema/<table>.txt` (1-to-1 with `sqlite_master` tables; see [store](server/store/README.md)); frontend message contracts live per-domain under `tests/contracts/messages/<domain>.json` (1-to-1 with `client/src/features/<domain>/messages.ts`; see [client](client/src/features/README.md)).
   - Freeze: `desk_`/`folio_run_`, `folio_session`/`x-desk-csrf`/`x-folio-language`, port `47321`, `desk.sqlite`/`.folio-runtime.sqlite`/`secrets.json`/`attachments`, deprecated (`npm run desk`, `DESK_URL`/`DESK_TOKEN`, `/progress`, `/submit`; remove separately).
   - UI: `docs/DESIGN.md`, `docs/ui-review-checklist.md`; tokens only in `client/src/styles/tokens.css`; `happy-dom` tests + desktop/narrow check.
   - Containers: `Dockerfile` + `docker-compose.yml`, `tunnel` net, no host ports. No deploy/push/touching running containers unless asked.
