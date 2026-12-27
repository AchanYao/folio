import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import Database from "better-sqlite3";
import { afterEach, describe, expect, it } from "vitest";
import { openFolio } from "../server/open.js";
import { applyResourceMigration, verifyResourceMigrationBackup } from "../server/resource-migration/apply.js";
import { previewResourceMigration } from "../server/resource-migration/evaluate.js";
import type { ResourceMigrationManifest } from "../server/resource-migration/types.js";
import { FolioStore } from "../server/store/index.js";
import { readSchedulingSettings } from "../server/scheduling-settings.js";
import { authed, FakeSession, fixturePassphrase, login } from "./helpers.js";

const tempDirs: string[] = [];
const closers: Array<() => Promise<void>> = [];

afterEach(async () => {
  while (closers.length) {
    await closers.pop()?.();
  }
  while (tempDirs.length) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

function makeTempDir(prefix = "folio-res-mig-"): string {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function seedLegacyDb(dbPath: string, opts?: { heterogeneousSameProject?: boolean }) {
  const store = new FolioStore(dbPath);
  const now = "2026-12-20T00:00:00.000Z";
  store.connections.insertConnection({
    id: "con_mac",
    name: "Mac Studio",
    url: "ws://127.0.0.1:6767/ws",
    transport: "direct",
    relay_security: null,
    watch_enabled: 1,
    inject_folio_mcp: 1,
    system_prompt: "",
    server_id: null,
    endpoint_generation: 1,
    sort_order: 0,
    created_at: now,
    updated_at: now,
  });
  store.tasks.insertProject({
    id: "prj_a",
    name: "Atlas",
    summary: "",
    default_template_id: null,
    default_connection_id: "con_mac",
    default_cwd: "/work/atlas",
    worktree_base: null,
    worktree_enabled: 1,
    created_at: now,
    updated_at: now,
  });
  store.tasks.insertProject({
    id: "prj_b",
    name: "Field Notes",
    summary: "",
    default_template_id: null,
    default_connection_id: "con_mac",
    default_cwd: "/work/notes",
    worktree_base: null,
    worktree_enabled: 1,
    created_at: now,
    updated_at: now,
  });
  store.db.prepare("UPDATE projects SET archived_at = ? WHERE id = ?").run(now, "prj_b");
  store.templates.insertWorkflowTemplate({
    id: "tpl_a",
    name: "发布流",
    description: "",
    catalog_connection_id: "con_mac",
    max_rejects: 3,
    reject_limit_prompt: "",
    archive_agent_on_stage_deliver: 0,
    archive_workspace_on_workflow_complete: 0,
    reuse_stage_agent: 1,
    version: 0,
    created_at: now,
    updated_at: now,
  }, [{
    position: 0,
    name: "推送主干",
    kind: "agent",
    prompt_template: "push",
    connection_id: null,
    cwd: null,
    provider: "omp/viate/grok-4.7",
    mode_id: null,
    thinking_option_id: null,
    model_candidates_json: JSON.stringify([{ provider: "omp/viate/grok-4.7", modeId: null, thinkingOptionId: null }]),
    isolate_workspace: 0,
    delay_seconds: null,
    wait_until: null,
    wait_until_time: null,
    wait_timezone: null,
    auto_advance: 1,
    default_reject_position: null,
    allow_agent_edit_task: 0,
    allow_agent_spawn_tasks: 0,
    allow_agent_edit_future_stages: 0,
    allow_agent_submit_setup_proposal: 0,
  }]);

  store.db.prepare("UPDATE projects SET default_template_id = 'tpl_a', max_concurrency = 2 WHERE id = 'prj_a'").run();
  store.db.prepare("UPDATE projects SET max_concurrency = 1 WHERE id = 'prj_b'").run();

  const tplStageId = store.templates.listWorkflowStages("tpl_a")[0]!.id;
  store.db.prepare("UPDATE workflow_stages SET max_concurrency = 1, concurrency_key = 'push-main' WHERE id = ?").run(tplStageId);

  store.db.prepare(`
    INSERT INTO tasks(id, project_id, title, description, status, owner_type, owner_name, reviewer_name, next_action, acceptance_criteria, created_at, updated_at, template_id, workflow_state, current_stage_id, current_run_id)
    VALUES ('tsk_a1', 'prj_a', 'A运行中', '', 'in_progress', 'human', '人', '人', '', '', ?, ?, 'tpl_a', 'running', 'tstg_a1', 'run_a1')
  `).run(now, now);
  store.db.prepare(`
    INSERT INTO task_stages(id, task_id, source_stage_id, position, name, kind, prompt_template, model_candidates_json, auto_advance, status, max_concurrency, concurrency_key, created_at, updated_at)
    VALUES ('tstg_a1', 'tsk_a1', ?, 0, '推送主干', 'agent', 'push', '[]', 1, 'active', 1, 'push-main', ?, ?)
  `).run(tplStageId, now, now);
  store.db.prepare(`
    INSERT INTO stage_runs(id, task_id, task_stage_id, attempt, kind, status, connection_id, paseo_agent_id, paseo_endpoint_generation, provider, started_at, updated_at)
    VALUES ('run_a1', 'tsk_a1', 'tstg_a1', 1, 'agent', 'running', 'con_mac', 'agt_a1', 1, 'omp/viate/grok-4.7', ?, ?)
  `).run(now, now);
  store.db.prepare(`
    INSERT INTO run_tokens(id, stage_run_id, task_id, token_hash, actor_name, created_at)
    VALUES ('rtok_a1', 'run_a1', 'tsk_a1', 'hash_a1', 'agent', ?)
  `).run(now);

  store.db.prepare(`
    INSERT INTO tasks(id, project_id, title, description, status, owner_type, owner_name, reviewer_name, next_action, acceptance_criteria, created_at, updated_at, template_id, workflow_state, current_stage_id, current_run_id)
    VALUES ('tsk_b1', 'prj_b', 'B待交付', '', 'in_progress', 'human', '人', '人', '', '', ?, ?, NULL, 'awaiting_delivery', 'tstg_b1', 'run_b1')
  `).run(now, now);
  store.db.prepare(`
    INSERT INTO task_stages(id, task_id, source_stage_id, position, name, kind, prompt_template, model_candidates_json, auto_advance, status, max_concurrency, concurrency_key, created_at, updated_at)
    VALUES ('tstg_b1', 'tsk_b1', NULL, 0, '推送主干', 'agent', 'push', '[]', 1, 'active', 2, 'push-main', ?, ?)
  `).run(now, now);
  store.db.prepare(`
    INSERT INTO stage_runs(id, task_id, task_stage_id, attempt, kind, status, connection_id, paseo_agent_id, paseo_endpoint_generation, provider, started_at, updated_at)
    VALUES ('run_b1', 'tsk_b1', 'tstg_b1', 1, 'agent', 'awaiting_delivery', 'con_mac', 'agt_b1', 1, 'omp/viate/grok-4.7', ?, ?)
  `).run(now, now);

  if (opts?.heterogeneousSameProject) {
    store.db.prepare(`
      INSERT INTO tasks(id, project_id, title, description, status, owner_type, owner_name, reviewer_name, next_action, acceptance_criteria, created_at, updated_at, template_id, workflow_state, current_stage_id)
      VALUES ('tsk_a2', 'prj_a', 'A冲突', '', 'in_progress', 'human', '人', '人', '', '', ?, ?, NULL, 'waiting_slot', 'tstg_a2')
    `).run(now, now);
    store.db.prepare(`
      INSERT INTO task_stages(id, task_id, source_stage_id, position, name, kind, prompt_template, model_candidates_json, auto_advance, status, max_concurrency, concurrency_key, created_at, updated_at)
      VALUES ('tstg_a2', 'tsk_a2', NULL, 0, '推送主干2', 'agent', 'push', '[]', 1, 'pending', 3, 'push-main', ?, ?)
    `).run(now, now);
  }

  // Remove the auto_empty marker written when the fresh file had 0 legacy rows so this simulates a real pre-cutover legacy DB.
  store.db.prepare("DELETE FROM settings WHERE key = 'resource.migration.v1'").run();
  store.close();
}

function makeConsistentBackup(dataDir: string, backupDir: string): string {
  mkdirSync(backupDir, { recursive: true });
  const backupDbPath = path.join(backupDir, "desk.sqlite");
  const src = new Database(path.join(dataDir, "desk.sqlite"), { readonly: true });
  src.exec(`VACUUM INTO '${backupDbPath.replace(/'/g, "''")}'`);
  src.close();
  return backupDbPath;
}

describe("resource migration local tool and fail-closed startup gate (AC 7)", () => {
  it("blocks startup before cutover, isolates same-name keys per project with distinct partition capacities, verifies backup, applies atomically, and is idempotent", async () => {
    const dataDir = makeTempDir("folio-ac7-data-");
    const dbPath = path.join(dataDir, "desk.sqlite");
    const attachmentsDir = path.join(dataDir, "attachments");
    mkdirSync(attachmentsDir, { recursive: true });
    writeFileSync(path.join(dataDir, "secrets.json"), JSON.stringify({}), "utf8");
    seedLegacyDb(dbPath);

    // 1) Fail-closed startup before cutover.
    expect(() => openFolio({ DESK_DEMO: "0", DESK_DATA_DIR: dataDir }, { opener: () => new FakeSession() })).toThrow(/旧并发限制|本地升级工具/);

    // 2) Preview shows legacy project caps and same-name key 'push-main' across projects with distinct partition capacities (NOT flagged as heterogeneous conflict!).
    const preview = previewResourceMigration(dbPath);
    expect(preview.requiresCutover).toBe(true);
    expect(preview.alreadyMigrated).toBe(false);
    expect(preview.sources.filter((s) => s.kind === "project_cap")).toHaveLength(2);
    expect(preview.conflicts.some((c) => c.code === "heterogeneous_partition_limit")).toBe(false);
    expect(preview.conflicts.filter((c) => c.code === "unknown_project_cap_motive")).toHaveLength(2);
    expect(preview.conflicts.filter((c) => c.code === "host_budget_unconfirmed")).toHaveLength(1);

    const suggestedKeyPool = preview.suggestedPools.find((p) => p.scope === "per_project")!;
    expect(suggestedKeyPool).toBeDefined();
    expect(suggestedKeyPool.release).toBe("stage");
    expect(suggestedKeyPool.capacity).toBe(1);
    expect(suggestedKeyPool.partitionCapacities).toEqual([{ projectId: "prj_b", capacity: 2 }]);

    // 3) Pre-write backup gate: corrupt or mismatched backup rejects cleanly with zero live DB writes.
    const backupDir = makeTempDir("folio-ac7-bak-");
    const badBackup = path.join(backupDir, "corrupt.sqlite");
    writeFileSync(badBackup, "not-a-sqlite-file", "utf8");
    expect(() => verifyResourceMigrationBackup({
      backupPath: badBackup,
      expectedBaselineHash: preview.baselineHash,
      attachmentsDir,
    })).toThrow();

    // 4) Build confirmed manifest (prj_a = anti-overload remove, prj_b = business quota pool cap 1, con_mac = 6-pt host pool).
    const manifest: ResourceMigrationManifest = {
      sourceVersion: preview.sourceVersion,
      planToken: "",
      pools: [
        { poolRef: "host_mac", name: "Mac Studio", scope: "host", targetId: "con_mac", capacity: 6, release: "run" },
        { poolRef: "prj_b_quota", name: "Field Notes 配额", scope: "project", targetId: "prj_b", capacity: 1, release: "run" },
        suggestedKeyPool,
      ],
      hosts: [{ connectionId: "con_mac", poolRef: "host_mac" }],
      decisions: preview.sources.map((src) => {
        if (src.kind === "project_cap" && src.projectId === "prj_a") return { source: src.source, action: "remove", reason: "anti_overload" };
        if (src.kind === "project_cap" && src.projectId === "prj_b") return { source: src.source, action: "bind", poolRef: "prj_b_quota" };
        return { source: src.source, action: "bind", poolRef: suggestedKeyPool.poolRef };
      }),
    };
    const confirmedPreview = previewResourceMigration(dbPath, manifest);
    expect(confirmedPreview.conflicts).toHaveLength(0);
    manifest.planToken = confirmedPreview.planToken;

    // Pure non-legacy runtime mutation does NOT invalidate planToken!
    const touch = new Database(dbPath);
    touch.prepare("UPDATE stage_runs SET last_message = 'still working' WHERE id = 'run_a1'").run();
    touch.close();

    const freshBackup = makeConsistentBackup(dataDir, makeTempDir("folio-ac7-bak2-"));
    const applied = await applyResourceMigration({
      dbPath,
      manifest,
      backupPath: freshBackup,
      attachmentsDir,
    });
    expect(applied.status).toBe("applied");
    expect(applied.createdPools.map((p) => p.scope).sort()).toEqual(["host", "per_project", "project"]);
    const perProjectPool = applied.createdPools.find((p) => p.scope === "per_project")!;
    expect(perProjectPool.release).toBe("stage");
    expect(perProjectPool.capacity).toBe(1);
    expect(perProjectPool.partitionCapacities).toEqual([{ projectId: "prj_b", capacity: 2 }]);

    // 5) Verify running/parked runs & tokens preserved, legacy columns cleared, and idempotent re-run succeeds.
    const storeCheck = new FolioStore(dbPath);
    expect(storeCheck.runs.getStageRun("run_a1")?.status).toBe("running");
    expect(storeCheck.runs.getStageRun("run_b1")?.status).toBe("awaiting_delivery");
    expect(storeCheck.auth.activeRunTokens("run_a1")).toHaveLength(1);
    expect(storeCheck.db.prepare("SELECT COUNT(*) AS n FROM projects WHERE max_concurrency > 0").get()).toEqual({ n: 0 });
    expect(storeCheck.db.prepare("SELECT COUNT(*) AS n FROM workflow_stages WHERE max_concurrency IS NOT NULL OR concurrency_key IS NOT NULL").get()).toEqual({ n: 0 });
    expect(storeCheck.db.prepare("SELECT COUNT(*) AS n FROM task_stages WHERE max_concurrency IS NOT NULL OR concurrency_key IS NOT NULL").get()).toEqual({ n: 0 });
    const stageA = storeCheck.workflow.getTaskStage("tstg_a1")!;
    expect(JSON.parse(stageA.resource_claims_json)).toEqual([{ poolId: perProjectPool.id, cost: 1 }]);
    expect(readSchedulingSettings(storeCheck).resourcePools).toHaveLength(3);
    storeCheck.close();

    // Idempotent re-run returns alreadyMigrated = true!
    const rerun = await applyResourceMigration({
      dbPath,
      manifest,
      backupPath: freshBackup,
      attachmentsDir,
    });
    expect(rerun.status).toBe("already_migrated");

    // 6) Live server boots cleanly after cutover AND rejects legacy writes with 400 resource_field_retired.
    const desk = openFolio({ DESK_DEMO: "0", DESK_DATA_DIR: dataDir }, { opener: () => new FakeSession() });
    closers.push(() => desk.close());
    const auth = await login(desk.app, fixturePassphrase(desk.store));
    const rejected = await desk.app.request("http://localhost/api/projects", authed(auth, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: "旧字段", maxConcurrency: 2 }),
    }));
    expect(rejected.status).toBe(400);
    expect((await rejected.json() as { error: { code: string } }).error.code).toBe("resource_field_retired");
  });

  it("blocks heterogeneous limits within one project partition, rejects stale planToken on new legacy source, and rolls back atomically on mid-write failure", async () => {
    const dataDir = makeTempDir("folio-ac7-het-");
    const dbPath = path.join(dataDir, "desk.sqlite");
    const attachmentsDir = path.join(dataDir, "attachments");
    mkdirSync(attachmentsDir, { recursive: true });
    seedLegacyDb(dbPath, { heterogeneousSameProject: true });

    const preview = previewResourceMigration(dbPath);
    expect(preview.conflicts.some((c) => c.code === "heterogeneous_partition_limit")).toBe(true);

    // Adding a new legacy source invalidates planToken (409 resource_migration_stale).
    const raw = new Database(dbPath);
    raw.prepare("INSERT INTO projects(id, name, summary, max_concurrency, created_at, updated_at) VALUES ('prj_new_leg', '新增旧限', '', 4, 't0', 't0')").run();
    raw.close();
    const freshBackup = makeConsistentBackup(dataDir, makeTempDir("folio-ac7-stale-bak-"));
    const staleManifest: ResourceMigrationManifest = {
      sourceVersion: preview.sourceVersion,
      planToken: preview.planToken,
      pools: [{ poolRef: "host_mac", name: "Mac Studio", scope: "host", targetId: "con_mac", capacity: 6, release: "run" }],
      hosts: [{ connectionId: "con_mac", poolRef: "host_mac" }],
      decisions: preview.sources.map((src) => ({ source: src.source, action: "remove" })),
    };
    await expect(applyResourceMigration({
      dbPath,
      manifest: staleManifest,
      backupPath: freshBackup,
      attachmentsDir,
    })).rejects.toThrow(/变化|stale|过时|过期|重新/i);

    // Fresh preview + injected mid-write failure rolls back atomically with zero partial mutations!
    const freshPreview = previewResourceMigration(dbPath);
    const bak2 = makeConsistentBackup(dataDir, makeTempDir("folio-ac7-rb-bak-"));
    const keyPool = freshPreview.suggestedPools.find((p) => p.scope === "per_project")!;
    const goodManifest: ResourceMigrationManifest = {
      sourceVersion: freshPreview.sourceVersion,
      planToken: "",
      pools: [
        { poolRef: "host_mac", name: "Mac Studio", scope: "host", targetId: "con_mac", capacity: 6, release: "run" },
        { ...keyPool, capacity: 2, partitionCapacities: [{ projectId: "prj_a", capacity: 2 }, { projectId: "prj_b", capacity: 2 }] },
      ],
      hosts: [{ connectionId: "con_mac", poolRef: "host_mac" }],
      decisions: freshPreview.sources.map((src) => (
        src.kind === "project_cap"
          ? { source: src.source, action: "remove" }
          : { source: src.source, action: "bind", poolRef: keyPool.poolRef }
      )),
    };
    const goodPreview = previewResourceMigration(dbPath, goodManifest);
    expect(goodPreview.conflicts).toHaveLength(0);
    goodManifest.planToken = goodPreview.planToken;
    await expect(applyResourceMigration({
      dbPath,
      manifest: goodManifest,
      backupPath: bak2,
      attachmentsDir,
      _injectFailureAfterWrite: true,
    })).rejects.toThrow();

    // Live DB remains completely untouched!
    const check = new Database(dbPath, { readonly: true });
    expect(check.prepare("SELECT COUNT(*) AS n FROM projects WHERE max_concurrency > 0").get()).toEqual({ n: 3 });
    expect(check.prepare("SELECT value FROM settings WHERE key = 'resource.migration.v1'").get()).toBeUndefined();
    check.close();
  });

  it("B-MIG-1 + B-SEC-5 + Important #6: rejects untokenized baseToken/tampered manifest, scans non-default task templates & historical reuse hosts, blocks over-budget inflight without confirmation, fails closed on corrupt claims, and validates preview/dangling/existing pool conflicts", async () => {
    const dataDir = makeTempDir("folio-ac7-b1-");
    const dbPath = path.join(dataDir, "desk.sqlite");
    const attachmentsDir = path.join(dataDir, "attachments");
    mkdirSync(attachmentsDir, { recursive: true });
    seedLegacyDb(dbPath);

    // Add two extra connections: con_tpl (used only by a non-default task template) and con_hist (used only by a historical reused stage_run).
    const db = new Database(dbPath);
    const now = "2026-12-20T00:00:00.000Z";
    db.prepare(`
      INSERT INTO connections(id, name, url, transport, watch_enabled, inject_folio_mcp, system_prompt, endpoint_generation, sort_order, created_at, updated_at)
      VALUES ('con_tpl', 'TplHost', 'ws://127.0.0.1:6770/ws', 'direct', 1, 1, '', 1, 1, ?, ?),
             ('con_hist', 'HistHost', 'ws://127.0.0.1:6771/ws', 'direct', 1, 1, '', 1, 2, ?, ?)
    `).run(now, now, now, now);
    db.prepare(`
      INSERT INTO workflow_templates(id, name, description, max_rejects, reject_limit_prompt, archive_agent_on_stage_deliver, archive_workspace_on_workflow_complete, reuse_stage_agent, version, created_at, updated_at)
      VALUES ('tpl_extra', 'ExtraTpl', '', 3, '', 0, 0, 1, 0, ?, ?)
    `).run(now, now);
    db.prepare(`
      INSERT INTO workflow_stages(id, template_id, position, name, kind, prompt_template, connection_id, model_candidates_json, auto_advance, created_at, updated_at)
      VALUES ('ws_extra', 'tpl_extra', 0, 'ExtraStage', 'agent', 'p', 'con_tpl', '[]', 1, ?, ?)
    `).run(now, now);
    // Open task in prj_a binding non-default tpl_extra + historical stage_run with paseo_agent_id on con_hist + a second running run on con_mac (creating 2 running runs on con_mac!).
    db.prepare(`
      INSERT INTO tasks(id, project_id, title, description, status, owner_type, owner_name, reviewer_name, next_action, acceptance_criteria, created_at, updated_at, template_id, workflow_state, current_stage_id, current_run_id)
      VALUES ('tsk_a_extra', 'prj_a', 'A额外', '', 'in_progress', 'human', '人', '人', '', '', ?, ?, 'tpl_extra', 'running', 'tstg_a_extra', 'run_a_extra2')
    `).run(now, now);
    db.prepare(`
      INSERT INTO task_stages(id, task_id, position, name, kind, prompt_template, model_candidates_json, auto_advance, status, host_weight, created_at, updated_at)
      VALUES ('tstg_a_extra', 'tsk_a_extra', 0, 'Extra', 'agent', 'p', '[]', 1, 'active', 3, ?, ?)
    `).run(now, now);
    db.prepare(`
      INSERT INTO stage_runs(id, task_id, task_stage_id, attempt, kind, status, connection_id, paseo_agent_id, paseo_endpoint_generation, provider, started_at, updated_at)
      VALUES ('run_a_hist', 'tsk_a_extra', 'tstg_a_extra', 1, 'agent', 'delivered', 'con_hist', 'agt_hist', 1, 'omp/viate/grok-4.7', ?, ?),
             ('run_a_extra2', 'tsk_a_extra', 'tstg_a_extra', 2, 'agent', 'running', 'con_mac', 'agt_extra2', 1, 'omp/viate/grok-4.7', ?, ?)
    `).run(now, now, now, now);
    // Also record a retired pool ID to ensure manifest cannot collide with retired IDs.
    db.prepare("INSERT OR REPLACE INTO settings(key, value) VALUES ('scheduling.retired_pool_ids.v1', ?)").run(JSON.stringify(["rpl_retired"]));
    db.close();

    // B-MIG-1 ②: preview must discover ALL 3 hosts (con_mac, con_tpl from non-default task template, con_hist from historical reused stage_run).
    const basePreview = previewResourceMigration(dbPath);
    const hostIds = basePreview.hosts.map((h) => h.connectionId).sort();
    expect(hostIds).toEqual(["con_hist", "con_mac", "con_tpl"]);

    const keyPool = basePreview.suggestedPools.find((p) => p.scope === "per_project")!;

    // Important #6: Invalid bind poolRef or dangling decision MUST remain as conflicts in preview!
    const badPreview = previewResourceMigration(dbPath, {
      sourceVersion: basePreview.sourceVersion,
      pools: [{ poolRef: "rpl_retired", name: "Bad", scope: "global", capacity: 1, release: "run" }],
      hosts: [{ connectionId: "con_mac", unbounded: true }, { connectionId: "con_tpl", unbounded: true }, { connectionId: "con_hist", unbounded: true }],
      decisions: [
        ...basePreview.sources.map((src) => ({ source: src.source, action: "bind" as const, poolRef: "nonexistent_pool" })),
        { source: "project_cap:dangling_prj", action: "remove" as const },
      ],
    });
    expect(badPreview.conflicts.some((c) => c.code === "invalid_manifest" && c.source === "project_cap:dangling_prj")).toBe(true);
    expect(badPreview.conflicts.some((c) => c.code === "unknown_project_cap_motive")).toBe(true);

    // B-MIG-1 ①: con_mac has run_a1 (weight 1) + run_a_extra2 (weight 3) = 4 pts running.
    // Proposing host_mac capacity=3 triggers over_budget_inflight conflict!
    const overBudgetManifest: ResourceMigrationManifest = {
      sourceVersion: basePreview.sourceVersion,
      planToken: "",
      pools: [
        { poolRef: "host_mac", name: "Mac Studio", scope: "host", targetId: "con_mac", capacity: 3, release: "run" },
        keyPool,
      ],
      hosts: [
        { connectionId: "con_mac", poolRef: "host_mac" },
        { connectionId: "con_tpl", unbounded: true },
        { connectionId: "con_hist", unbounded: true },
      ],
      decisions: basePreview.sources.map((src) => (
        src.kind === "project_cap"
          ? { source: src.source, action: "remove" as const }
          : { source: src.source, action: "bind" as const, poolRef: keyPool.poolRef }
      )),
    };
    const overPreview = previewResourceMigration(dbPath, overBudgetManifest);
    expect(overPreview.conflicts.some((c) => c.code === "over_budget_inflight" && c.source === "pool:host_mac")).toBe(true);

    const bak = makeConsistentBackup(dataDir, makeTempDir("folio-ac7-b1-bak-"));
    // B-MIG-1 ③: Rejects basePreview.planToken (no longer allowed as bypass!).
    await expect(applyResourceMigration({
      dbPath,
      manifest: { ...overBudgetManifest, planToken: basePreview.planToken },
      backupPath: bak,
      attachmentsDir,
    })).rejects.toThrow(/变化|stale|过期|重新/i);

    // B-MIG-1 ①: Even with matching planToken, blocks apply while over_budget_inflight is unconfirmed!
    await expect(applyResourceMigration({
      dbPath,
      manifest: { ...overBudgetManifest, planToken: overPreview.planToken },
      backupPath: bak,
      attachmentsDir,
    })).rejects.toThrow();

    // B-SEC-5: Corrupt resource_claims_json in task_stages fails closed in apply!
    const confirmedManifest: ResourceMigrationManifest = { ...overBudgetManifest, confirmOverBudget: true, planToken: "" };
    const confirmedPreview = previewResourceMigration(dbPath, confirmedManifest);
    expect(confirmedPreview.conflicts).toHaveLength(0);
    confirmedManifest.planToken = confirmedPreview.planToken;

    const corruptDb = new Database(dbPath);
    corruptDb.prepare("UPDATE task_stages SET resource_claims_json = '{bad' WHERE id = 'tstg_a1'").run();
    corruptDb.close();
    const corruptBak = makeConsistentBackup(dataDir, makeTempDir("folio-ac7-corrupt-bak-"));
    await expect(applyResourceMigration({
      dbPath,
      manifest: confirmedManifest,
      backupPath: corruptBak,
      attachmentsDir,
    })).rejects.toThrow(/损坏|corrupt/i);

    // Repair claims -> confirmed over-budget manifest applies cleanly!
    const fixDb = new Database(dbPath);
    fixDb.prepare("UPDATE task_stages SET resource_claims_json = '[]' WHERE id = 'tstg_a1'").run();
    fixDb.close();
    const goodBak = makeConsistentBackup(dataDir, makeTempDir("folio-ac7-ok-bak-"));
    const applied = await applyResourceMigration({
      dbPath,
      manifest: confirmedManifest,
      backupPath: goodBak,
      attachmentsDir,
    });
    expect(applied.status).toBe("applied");

    // Malformed manifest entries return invalid_manifest conflicts instead of throwing TypeError.
    const malformedPreview = previewResourceMigration(dbPath, {
      sourceVersion: 0,
      pools: [null as never, { poolRef: "bad_part", name: "Bad", scope: "per_project", targetId: null, capacity: 2, release: "run", partitionCapacities: "not-array" as never }],
      decisions: [null as never],
      hosts: [null as never],
    });
    expect(malformedPreview.conflicts.some((c) => c.code === "invalid_manifest")).toBe(true);
  });
});
