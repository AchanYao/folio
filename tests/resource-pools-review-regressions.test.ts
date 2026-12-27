import Database from "better-sqlite3";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { OpenedFolio } from "../server/open.js";
import { parseResourceClaimsJson, parseResourceResumeJson } from "@shared/resource-pools.js";
import { applyResourceMigration } from "../server/resource-migration/apply.js";
import { previewResourceMigration } from "../server/resource-migration/evaluate.js";
import { handleConnectionDeletedInTx, readSchedulingSettings } from "../server/domain/resource-pools/settings.js";
import { SCHEDULING_SETTING_KEY } from "../server/store/settings.js";
import {
  authed,
  boot,
  catalogConnectionFor,
  cleanup,
  FakeSession,
  login,
  sampleAgent,
  upsertResourcePool,
  withStoredVersion,
} from "./helpers.js";

const opened: Array<{ root: string; close(): Promise<void> }> = [];
const tempDirs: string[] = [];

afterEach(async () => {
  for (const desk of opened.splice(0)) {
    await desk.close();
    await cleanup(desk.root);
  }
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

type Auth = { cookie: string; csrf: string };

async function req(desk: OpenedFolio, auth: Auth, method: string, urlPath: string, body?: unknown) {
  const payload = withStoredVersion(desk.store, method, urlPath, body);
  return desk.app.request(`http://localhost${urlPath}`, authed(auth, {
    method,
    ...(payload === undefined ? {} : { headers: { "content-type": "application/json" }, body: JSON.stringify(payload) }),
  }));
}

async function settle(): Promise<void> {
  for (let i = 0; i < 8; i += 1) await new Promise((resolve) => setTimeout(resolve, 10));
}

async function setupEnv(hostCapacity = 4) {
  const session = new FakeSession();
  session.holdWaits = true;
  session.serverId = "srv_reg";
  const desk = await boot({ session });
  opened.push(desk);
  const auth = await login(desk.app, desk.passphrase);
  const conRes = await req(desk, auth, "POST", "/api/connections", {
    name: "Host Main",
    url: "ws://127.0.0.1:6767/ws",
    password: "local-test-value",
  });
  expect(conRes.status).toBe(201);
  const hostId = (await conRes.json() as { connection: { id: string } }).connection.id;
  expect((await req(desk, auth, "POST", `/api/connections/${hostId}/watch`, {})).status).toBe(200);
  const hostPool = upsertResourcePool(desk.store, {
    name: "Host Pool",
    scope: "host",
    targetId: hostId,
    capacity: hostCapacity,
    release: "run",
  });
  const prjRes = await req(desk, auth, "POST", "/api/projects", {
    name: "RegProject",
    defaultConnectionId: hostId,
    defaultCwd: "/work/reg",
  });
  const projectId = (await prjRes.json() as { project: { id: string } }).project.id;
  const tplRes = await req(desk, auth, "POST", "/api/templates", {
    name: "RegFlow",
    catalogConnectionId: catalogConnectionFor(desk.store),
    stages: [{
      name: "Impl",
      kind: "agent",
      position: 0,
      hostWeight: 2,
      promptTemplate: "Do work",
      modelCandidates: [
        { provider: "omp/model-a", modeId: null, thinkingOptionId: null },
        { provider: "omp/model-b", modeId: null, thinkingOptionId: null },
      ],
      autoAdvance: true,
    }],
  });
  const templateId = (await tplRes.json() as { template: { id: string } }).template.id;
  return { desk, session, auth, hostId, hostPool, projectId, templateId };
}

describe("resource pools code-review regressions", () => {
  it("B1 + B2: queues interrupted resume from a still-running DB row under over-budget and never auto-resends on replay", async () => {
    const { desk, session, auth, hostId, hostPool, projectId, templateId } = await setupEnv(4);

    // Start two weight-2 tasks filling capacity 4/4, then lower host capacity to 3 (over-budget 4/3).
    const t1 = (await (await req(desk, auth, "POST", "/api/tasks", { projectId, title: "T1", templateId })).json() as { task: { id: string } }).task.id;
    const t2 = (await (await req(desk, auth, "POST", "/api/tasks", { projectId, title: "T2", templateId })).json() as { task: { id: string } }).task.id;
    expect((await req(desk, auth, "POST", `/api/tasks/${t1}/start`, {})).status).toBe(200);
    expect((await req(desk, auth, "POST", `/api/tasks/${t2}/start`, {})).status).toBe(200);
    upsertResourcePool(desk.store, { id: hostPool.id, name: "Host Pool", scope: "host", targetId: hostId, capacity: 3, release: "run" });

    const run1 = desk.store.runs.getStageRun(desk.store.tasks.getTask(t1)!.current_run_id!)!;
    expect(run1.status).toBe("running");

    // B2: Runtime interruption on T1 while DB status is still "running" must release T1's run-pool holding
    // during admission check: remaining capacity is 3 - 2(T2) = 1 < 2(T1), so T1 MUST queue & park without burning retry count.
    const flows = (desk.engine as unknown as {
      flows: { resourceResume: { requestInterruptedResume(run: typeof run1, agent: ReturnType<typeof sampleAgent>): Promise<void> } };
    }).flows;
    const agentSnap = sampleAgent({ id: run1.paseo_agent_id!, status: "idle", updatedAt: "2026-12-26T10:00:00.000Z" });
    await flows.resourceResume.requestInterruptedResume(run1, agentSnap);
    await settle();

    const afterQueue = desk.store.runs.getStageRun(run1.id)!;
    expect(afterQueue.status).toBe("awaiting_delivery");
    expect(afterQueue.interrupted_resume_count).toBe(0);
    const parsedQueued = parseResourceResumeJson(afterQueue.resource_resume_json);
    expect(parsedQueued.ok && parsedQueued.resume?.phase).toBe("queued");
    expect(session.sends).toHaveLength(0);

    // B1: Force resume intent to `unknown` and replay same-source outage wake -> must NEVER auto-resend.
    const outageAt = "2026-12-26T10:05:00.000Z";
    const msgId = `outage-deliver-retry:${run1.id}:${outageAt}`;
    desk.store.runs.updateStageRun(run1.id, {
      outage_delivery_blocked_at: outageAt,
      resource_resume_json: JSON.stringify({
        kind: "outage",
        messageId: msgId,
        sourceRef: outageAt,
        connectionId: hostId,
        endpointGeneration: run1.paseo_endpoint_generation ?? 1,
        agentId: run1.paseo_agent_id,
        phase: "unknown",
        updatedAt: outageAt,
        unknownSince: outageAt,
      }),
      updated_at: outageAt,
    });
    const rFlow = (desk.engine as unknown as {
      flows: { resourceResume: { requestOutageDeliveryWake(run: typeof run1, collected: boolean): Promise<boolean> } };
    }).flows.resourceResume;
    // R2-B3: same-source replay returns true (handled so caller does not parkIdle/clobber state), clears duplicate outage flag, and NEVER auto-resends!
    const woke = await rFlow.requestOutageDeliveryWake(desk.store.runs.getStageRun(run1.id)!, true);
    expect(woke).toBe(true);
    expect(session.sends).toHaveLength(0);
    expect(desk.store.runs.getStageRun(run1.id)?.outage_delivery_blocked_at).toBeNull();
    const stillUnknown = parseResourceResumeJson(desk.store.runs.getStageRun(run1.id)!.resource_resume_json);
    expect(stillUnknown.ok && stillUnknown.resume?.phase).toBe("unknown");
  });

  it("B4: concurrent idle observation during an in-flight local send does not escalate sending to unknown", async () => {
    const { desk, session, auth, hostId, projectId, templateId } = await setupEnv(4);
    const t1 = (await (await req(desk, auth, "POST", "/api/tasks", { projectId, title: "InFlight", templateId })).json() as { task: { id: string } }).task.id;
    expect((await req(desk, auth, "POST", `/api/tasks/${t1}/start`, {})).status).toBe(200);
    const run1 = desk.store.runs.getStageRun(desk.store.tasks.getTask(t1)!.current_run_id!)!;

    // Hold bridge.send in-flight while invoking onObservedAgentState(idle).
    let releaseSend!: () => void;
    const sendStarted = new Promise<void>((resolve) => {
      const origSend = session.send.bind(session);
      session.send = async (...args) => {
        resolve();
        await new Promise<void>((r) => { releaseSend = r; });
        return origSend(...args);
      };
    });

    const outageAt = "2026-12-26T11:00:00.000Z";
    desk.store.runs.updateStageRun(run1.id, { outage_delivery_blocked_at: outageAt, updated_at: outageAt });
    const rFlow = (desk.engine as unknown as {
      flows: {
        resourceResume: {
          requestOutageDeliveryWake(run: typeof run1, collected: boolean): Promise<boolean>;
          onObservedAgentState(run: typeof run1, agent: ReturnType<typeof sampleAgent>): Promise<void>;
        };
      };
    }).flows.resourceResume;

    const wakePromise = rFlow.requestOutageDeliveryWake(desk.store.runs.getStageRun(run1.id)!, true);
    await sendStarted;

    // Mid-send observation reports idle with no matching turn yet.
    const midRun = desk.store.runs.getStageRun(run1.id)!;
    const midParsed = parseResourceResumeJson(midRun.resource_resume_json);
    expect(midParsed.ok && midParsed.resume?.phase).toBe("sending");
    await rFlow.onObservedAgentState(midRun, sampleAgent({ id: run1.paseo_agent_id!, status: "idle" }));

    // Must STILL be `sending`, NOT prematurely escalated to `unknown`.
    const stillParsed = parseResourceResumeJson(desk.store.runs.getStageRun(run1.id)!.resource_resume_json);
    expect(stillParsed.ok && stillParsed.resume?.phase).toBe("sending");

    releaseSend();
    await wakePromise;
    await settle();
    expect(desk.store.runs.getStageRun(run1.id)!.resource_resume_json).toBeNull();
    expect(desk.store.runs.getStageRun(run1.id)!.status).toBe("running");
    expect(hostId).toBeTruthy();
  });

  it("B5 + I1: migration apply binds task-only unique template key_scope and ignores archived stages consistently", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "folio-mig-b5-"));
    tempDirs.push(dir);
    const dbPath = path.join(dir, "desk.sqlite");
    const backupDir = path.join(dir, "backups");

    const seed = await boot();
    opened.push({ root: seed.root, close: async () => undefined });
    // Create project P1 (no default_template_id), template T1 used ONLY by a task in P1,
    // and an archived stage with legacy concurrency_key on a separate clean stage.
    const now = "2026-12-26T12:00:00.000Z";
    seed.store.tasks.insertProject({ id: "prj_p1", name: "P1", summary: "", created_at: now, updated_at: now });
    seed.store.db.prepare("INSERT INTO workflow_templates(id, name, created_at, updated_at) VALUES ('tpl_t1', 'T1', ?, ?)").run(now, now);
    seed.store.db.prepare(
      `INSERT INTO workflow_stages(id, template_id, position, name, kind, max_concurrency, concurrency_key, created_at, updated_at)
       VALUES ('ws_1', 'tpl_t1', 0, 'Deploy', 'agent', 1, 'prod-deploy', ?, ?)`,
    ).run(now, now);
    seed.store.db.prepare(
      `INSERT INTO workflow_stages(id, template_id, position, name, kind, max_concurrency, concurrency_key, archived_at, created_at, updated_at)
       VALUES ('ws_arch', 'tpl_t1', 1, 'Old', 'agent', 1, 'archived-only', ?, ?, ?)`,
    ).run(now, now, now);
    seed.store.tasks.insertTask({
      id: "tsk_1", project_id: "prj_p1", title: "Deploy task", description: "", status: "backlog",
      owner_type: "human", owner_name: "Owner", owner_agent_key: null, reviewer_name: "Owner",
      next_action: "", acceptance_criteria: "",
      template_id: "tpl_t1", created_at: now, updated_at: now,
    });
    seed.store.db.prepare("DELETE FROM settings WHERE key = 'resource.migration.v1'").run();
    const actualDbPath = path.join(seed.root, "desk", "desk.sqlite");
    await seed.close();

    const preview = previewResourceMigration(actualDbPath);
    expect(preview.requiresCutover).toBe(true);
    expect(preview.sources.map((s) => s.source)).toEqual(["key_scope:prj_p1/prod-deploy"]);

    const draftManifest = {
      sourceVersion: preview.sourceVersion,
      pools: preview.suggestedPools,
      decisions: preview.sources.map((s) => ({ source: s.source, action: "bind" as const, poolRef: s.suggestedPoolRef! })),
      hosts: [],
    };
    const finalPreview = previewResourceMigration(actualDbPath, draftManifest);
    const applied = await applyResourceMigration({
      dbPath: actualDbPath,
      manifest: { ...draftManifest, planToken: finalPreview.planToken },
      backupPath: path.join(backupDir, "pre-migration.sqlite"),
      createBackup: true,
    });
    expect(applied.updatedWorkflowStages).toBe(1);

    const verifyDb = new Database(actualDbPath, { readonly: true });
    try {
      const ws1 = verifyDb.prepare("SELECT resource_claims_json, concurrency_key, max_concurrency FROM workflow_stages WHERE id = 'ws_1'").get() as {
        resource_claims_json: string; concurrency_key: string | null; max_concurrency: number | null;
      };
      const parsed = parseResourceClaimsJson(ws1.resource_claims_json);
      expect(parsed.ok && parsed.claims).toHaveLength(1);
      expect(ws1.concurrency_key).toBeNull();
      expect(ws1.max_concurrency).toBeNull();
    } finally {
      verifyDb.close();
    }
    expect(dbPath).toBeTruthy();
  });

  it("I2 + I4: rejects retired fields on task-stage policy PATCH and avoids duplicate alias host pools on connection deletion", async () => {
    const { desk, auth, hostId, hostPool, projectId, templateId } = await setupEnv(4);
    const t1 = (await (await req(desk, auth, "POST", "/api/tasks", { projectId, title: "PolicyRetired", templateId })).json() as { task: { id: string } }).task.id;
    expect((await req(desk, auth, "POST", `/api/tasks/${t1}/start`, {})).status).toBe(200);
    const stageId = desk.store.workflow.listTaskStages(t1)[0]!.id;

    // I2: PATCH /api/tasks/:id/stages/:stageId must return 400 resource_field_retired.
    const retiredRes = await req(desk, auth, "PATCH", `/api/tasks/${t1}/stages/${stageId}`, { maxConcurrency: 2 });
    expect(retiredRes.status).toBe(400);
    expect((await retiredRes.json() as { error: { code: string } }).error.code).toBe("resource_field_retired");

    // I4: Three alias connections sharing server_id where C1 (deleted) and C3 hold pools while C2 has none
    // must merge C1 into C3 instead of creating a duplicate host pool on C2.
    const now = "2026-12-26T13:00:00.000Z";
    desk.store.connections.insertConnection({
      id: "con_alias_1", name: "Alias 1", url: "ws://127.0.0.1:7001", transport: "direct",
      relay_security: "none", watch_enabled: 0, inject_folio_mcp: 1, system_prompt: "",
      server_id: "srv_shared_alias", endpoint_generation: 1, created_at: now, updated_at: now,
    });
    desk.store.connections.insertConnection({
      id: "con_alias_2", name: "Alias 2", url: "ws://127.0.0.1:7002", transport: "direct",
      relay_security: "none", watch_enabled: 0, inject_folio_mcp: 1, system_prompt: "",
      server_id: "srv_shared_alias", endpoint_generation: 1, created_at: now, updated_at: now,
    });
    desk.store.connections.insertConnection({
      id: "con_alias_3", name: "Alias 3", url: "ws://127.0.0.1:7003", transport: "direct",
      relay_security: "none", watch_enabled: 0, inject_folio_mcp: 1, system_prompt: "",
      server_id: "srv_shared_alias", endpoint_generation: 1, created_at: now, updated_at: now,
    });
    // Manually seed two alias pools (simulating pre-merge state: C1 cap 4, C3 cap 6) and delete C1.
    const current = readSchedulingSettings(desk.store);
    desk.store.settings.setSetting(SCHEDULING_SETTING_KEY, JSON.stringify({
      ...current,
      resourcePools: [
        ...current.resourcePools,
        { id: "rpl_c1", name: "Pool C1", scope: "host", targetId: "con_alias_1", capacity: 4, release: "run" },
        { id: "rpl_c3", name: "Pool C3", scope: "host", targetId: "con_alias_3", capacity: 6, release: "run" },
      ],
      version: current.version + 1,
      updatedAt: now,
    }));

    desk.store.transaction(() => {
      handleConnectionDeletedInTx(desk.store, "con_alias_1", now);
    });
    const afterPools = readSchedulingSettings(desk.store).resourcePools.filter(
      (p) => p.scope === "host" && ["con_alias_1", "con_alias_2", "con_alias_3"].includes(p.targetId ?? ""),
    );
    expect(afterPools).toHaveLength(1);
    expect(afterPools[0]).toMatchObject({ id: "rpl_c3", targetId: "con_alias_3", capacity: 4 });
    expect(hostId && hostPool.id).toBeTruthy();
  });

  it("B3: queued switch_model resume defers fault consumption and executes the switch once capacity opens", async () => {
    const { desk, auth, hostId, hostPool, projectId, templateId } = await setupEnv(4);

    // Enable automatic model switching using the default built-in 429 rule.
    const currentMs = (await (await req(desk, auth, "GET", "/api/model-switch/config")).json() as { config: Record<string, unknown> }).config;
    const msRes = await req(desk, auth, "PUT", "/api/model-switch/config", {
      ...currentMs,
      enabled: true,
      cooldownSeconds: 0,
    });
    expect(msRes.status).toBe(200);

    const t1 = (await (await req(desk, auth, "POST", "/api/tasks", { projectId, title: "SwitchTarget", templateId })).json() as { task: { id: string } }).task.id;
    const t2 = (await (await req(desk, auth, "POST", "/api/tasks", { projectId, title: "Blocker", templateId })).json() as { task: { id: string } }).task.id;
    expect((await req(desk, auth, "POST", `/api/tasks/${t1}/start`, {})).status).toBe(200);
    expect((await req(desk, auth, "POST", `/api/tasks/${t2}/start`, {})).status).toBe(200);

    // Park T1 in awaiting_delivery (releases run pool) and lower host capacity to 3 (remaining 1 < 2 needed by T1).
    const run1Id = desk.store.tasks.getTask(t1)!.current_run_id!;
    desk.store.runs.updateStageRun(run1Id, { status: "awaiting_delivery", updated_at: "2026-12-26T14:00:00.000Z" });
    desk.store.tasks.updateTask(t1, { workflow_state: "awaiting_delivery", updated_at: "2026-12-26T14:00:00.000Z" });
    upsertResourcePool(desk.store, { id: hostPool.id, name: "Host Pool", scope: "host", targetId: hostId, capacity: 3, release: "run" });

    const run1 = desk.store.runs.getStageRun(run1Id)!;
    const stage1 = desk.store.workflow.getTaskStage(run1.task_stage_id)!;
    const msFlow = (desk.engine as unknown as {
      flows: { modelSwitch: { handleFailure(input: Record<string, unknown>): Promise<void> } };
    }).flows.modelSwitch;

    await msFlow.handleFailure({
      run: run1,
      ticket: null,
      stage: stage1,
      errorText: "HTTP 429 rate limit exceeded",
      observedError: "HTTP 429 rate limit exceeded",
      lastMessage: "partial work",
      safeLastMessage: "partial work",
      turnId: "turn_quota_b3",
    });
    await settle();

    // Must be queued (not stranded or switched while over-budget).
    const queuedRun = desk.store.runs.getStageRun(run1Id)!;
    expect(queuedRun.candidate_index).toBe(0);
    const parsed = parseResourceResumeJson(queuedRun.resource_resume_json);
    expect(parsed.ok && parsed.resume).toMatchObject({ kind: "switch_model", phase: "queued" });

    // Replaying the same failure while queued must stay queued cleanly.
    await msFlow.handleFailure({
      run: queuedRun,
      ticket: null,
      stage: stage1,
      errorText: "HTTP 429 rate limit exceeded",
      observedError: "HTTP 429 rate limit exceeded",
      lastMessage: "partial work",
      safeLastMessage: "partial work",
      turnId: "turn_quota_b3",
    });
    expect(desk.store.runs.getStageRun(run1Id)!.candidate_index).toBe(0);

    // Raise capacity back to 4 via settings API -> triggers drain -> claims switch_model and executes switch to candidate 1 (omp/model-b).
    const raiseRes = await req(desk, auth, "PATCH", "/api/settings/scheduling", {
      schedulingPolicy: "continue_current",
      version: readSchedulingSettings(desk.store).version,
      resourcePools: [{ id: hostPool.id, name: "Host Pool", scope: "host", targetId: hostId, capacity: 4, release: "run" }],
    });
    expect(raiseRes.status).toBe(200);
    await settle();

    const switched = desk.store.runs.getStageRun(run1Id)!;
    expect(switched.candidate_index).toBe(1);
    expect(switched.provider).toBe("omp/model-b");
    expect(switched.resource_resume_json).toBeNull();
  });
});
