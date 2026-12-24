import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import Database from "better-sqlite3";
import { afterEach, describe, expect, it } from "vitest";
import { DEFAULT_PROJECT_ID } from "@shared/default-project.js";
import { FolioStore } from "../server/store/index.js";
import { dryRunExternalEvent, ingestExternalEvent, ingestFromBody } from "../server/domain/events.js";
import { buildTaskRow } from "../server/domain/tasks/factory.js";
import type { WorkflowEngine } from "../server/domain/workflow/engine.js";
import { authed, boot, catalogConnectionFor, cleanup, FakeSession, login } from "./helpers.js";

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) await fn();
});

async function setupDesk() {
  const session = new FakeSession();
  const desk = await boot({ session });
  cleanups.push(async () => {
    await desk.close();
    await cleanup(desk.root);
  });
  const auth = await login(desk.app, desk.passphrase);
  const connectionId = catalogConnectionFor(desk.store);
  async function post(pathname: string, body: object) {
    const res = await desk.app.request(`http://localhost/api${pathname}`, authed(auth, {
      method: "POST",
      body: JSON.stringify(body),
    }));
    return res;
  }
  const prjA = ((await (await post("/projects", { name: "项目 A", defaultConnectionId: connectionId, defaultCwd: "/work/a" })).json()) as { project: { id: string } }).project.id;
  const prjB = ((await (await post("/projects", { name: "项目 B", defaultConnectionId: connectionId, defaultCwd: "/work/b" })).json()) as { project: { id: string } }).project.id;
  const tpl = ((await (await post("/templates", {
    name: "人工模板",
    catalogConnectionId: connectionId,
    stages: [{ position: 0, name: "人工", kind: "human_only", autoAdvance: false, promptTemplate: "看" }],
  })).json()) as { template: { id: string } }).template.id;
  return { desk, auth, session, connectionId, prjA, prjB, tpl, post };
}

describe("external identity terminal release & migration invariants", () => {
  it("migrates legacy terminal tasks, survives repeated restarts even when terminal updated_at is newer, and keeps foreign keys clean", () => {
    const root = mkdtempSync(path.join(tmpdir(), "folio-ext-mig-"));
    cleanups.push(async () => rmSync(root, { recursive: true, force: true }));
    const file = path.join(root, "desk.sqlite");

    // Seed an upgraded database, then simulate a pre-migration state where
    // a done task and closed task still hold external_namespace and column external_namespace_archived is missing.
    const initial = new FolioStore(file);
    const now = "2026-12-20T10:00:00.000Z";
    initial.tasks.insertProject({ id: "prj_mig", name: "迁移测试", summary: "", created_at: now, updated_at: now });
    initial.close();

    const raw = new Database(file);
    try {
      raw.exec("ALTER TABLE tasks DROP COLUMN external_namespace_archived");
      raw.prepare(
        `INSERT INTO tasks(
          id, project_id, title, description, status, owner_type, owner_name, reviewer_name,
          next_action, acceptance_criteria, workflow_state, external_ref, external_url,
          external_source_id, external_namespace, created_at, updated_at
        ) VALUES
          ('tsk_done_old', 'prj_mig', '已完成旧单', '', 'done', 'human', '人', '人', '', '', 'completed', 'github:github:o/r#1', 'https://github.com/o/r/issues/1', 'src_1', 'src:src_1', '2026-12-20T01:00:00.000Z', '2026-12-20T02:00:00.000Z'),
          ('tsk_closed_old', 'prj_mig', '已关闭旧单', '', 'closed', 'human', '人', '人', '', '', 'closed', 'github:github:o/r#2', 'https://github.com/o/r/issues/2', 'src_1', 'src:src_1', '2026-12-20T01:00:00.000Z', '2026-12-20T02:00:00.000Z'),
          ('tsk_active_old', 'prj_mig', '活跃旧单', '', 'in_progress', 'human', '人', '人', '', '', 'idle', 'github:github:o/r#3', 'https://github.com/o/r/issues/3', 'src_1', 'src:src_1', '2026-12-20T01:00:00.000Z', '2026-12-20T02:00:00.000Z')`,
      ).run();
    } finally {
      raw.close();
    }

    // First open migrates terminal tasks.
    const first = new FolioStore(file);
    try {
      expect(first.tasks.getTask("tsk_done_old")).toMatchObject({
        external_namespace: null,
        external_namespace_archived: "src:src_1",
        external_ref: "github:github:o/r#1",
        external_url: "https://github.com/o/r/issues/1",
        external_source_id: "src_1",
      });
      expect(first.tasks.getTask("tsk_closed_old")).toMatchObject({
        external_namespace: null,
        external_namespace_archived: "src:src_1",
        external_ref: "github:github:o/r#2",
      });
      expect(first.tasks.getTask("tsk_active_old")).toMatchObject({
        external_namespace: "src:src_1",
        external_namespace_archived: null,
      });

      // Insert a newer active task sharing the same external_ref as tsk_done_old,
      // then bump tsk_done_old.updated_at LATER than the active task.
      first.tasks.insertTask(buildTaskRow({
        id: "tsk_active_new",
        project_id: "prj_mig",
        title: "新活跃单",
        status: "in_progress",
        owner_name: "人",
        reviewer_name: "人",
        external_ref: "github:github:o/r#1",
        external_source_id: "src_1",
        external_namespace: "src:src_1",
        created_at: "2026-12-20T03:00:00.000Z",
        updated_at: "2026-12-20T03:00:00.000Z",
      }));
      first.db.prepare("UPDATE tasks SET updated_at = '2026-12-24T23:59:59.000Z' WHERE id = 'tsk_done_old'").run();
      expect(first.db.pragma("foreign_key_check")).toEqual([]);
    } finally {
      first.close();
    }

    // Repeated restarts must keep active occupancy intact and foreign keys clean.
    for (let i = 0; i < 3; i += 1) {
      const reopened = new FolioStore(file);
      try {
        expect(reopened.tasks.getTask("tsk_active_new")).toMatchObject({
          external_namespace: "src:src_1",
          external_namespace_archived: null,
        });
        expect(reopened.tasks.getTask("tsk_done_old")).toMatchObject({
          external_namespace: null,
          external_namespace_archived: "src:src_1",
        });
        expect(reopened.db.pragma("foreign_key_check")).toEqual([]);
      } finally {
        reopened.close();
      }
    }
  });

  it("guards insertTask for terminal rows and handles same-project reopen, detached conflict, and cross-project move conflicts", async () => {
    const f = await setupDesk();
    const now = "2026-12-24T08:00:00.000Z";

    // insertTask guard: terminal status archives external_namespace immediately.
    f.desk.store.tasks.insertTask(buildTaskRow({
      id: "tsk_term_insert",
      project_id: f.prjA,
      title: "直接插入已完成",
      status: "done",
      completed_at: now,
      owner_name: "人",
      reviewer_name: "人",
      external_ref: "github:o/r#10",
      external_namespace: "src:s1",
      created_at: now,
      updated_at: now,
    }));
    expect(f.desk.store.tasks.getTask("tsk_term_insert")).toMatchObject({
      external_namespace: null,
      external_namespace_archived: "src:s1",
    });

    // Reopen when no active holder exists restores external_namespace.
    f.desk.store.tasks.updateTask("tsk_term_insert", { status: "in_progress", updated_at: "2026-12-24T08:01:00.000Z" });
    expect(f.desk.store.tasks.getTask("tsk_term_insert")).toMatchObject({
      status: "in_progress",
      external_namespace: "src:s1",
      external_namespace_archived: null,
    });

    // Move back to done -> releases again.
    f.desk.store.tasks.updateTask("tsk_term_insert", { status: "done", completed_at: "2026-12-24T08:02:00.000Z", updated_at: "2026-12-24T08:02:00.000Z" });
    expect(f.desk.store.tasks.getTask("tsk_term_insert")).toMatchObject({
      external_namespace: null,
      external_namespace_archived: "src:s1",
    });

    // Create new active holder in same project.
    f.desk.store.tasks.insertTask(buildTaskRow({
      id: "tsk_holder",
      project_id: f.prjA,
      title: "活跃持有者",
      status: "in_progress",
      owner_name: "人",
      reviewer_name: "人",
      external_ref: "github:o/r#10",
      external_namespace: "src:s1",
      created_at: "2026-12-24T08:03:00.000Z",
      updated_at: "2026-12-24T08:03:00.000Z",
    }));

    // Same-project reopen while active holder exists: stays detached without 500 and records activity.
    f.desk.store.tasks.updateTask("tsk_term_insert", { status: "in_progress", updated_at: "2026-12-24T08:04:00.000Z" });
    expect(f.desk.store.tasks.getTask("tsk_term_insert")).toMatchObject({
      status: "in_progress",
      external_namespace: null,
      external_namespace_archived: "src:s1",
      external_ref: "github:o/r#10",
    });
    expect(f.desk.store.tasks.getTask("tsk_holder")?.external_namespace).toBe("src:s1");
    const detachedActivities = f.desk.store.collaboration.listActivity("tsk_term_insert")
      .filter((row) => row.kind === "external_identity_detached");
    expect(detachedActivities).toHaveLength(1);
    expect(detachedActivities[0]?.body).toContain("tsk_holder");

    // Legacy unbound done task (external_namespace_archived === null) must not reverse-claim from external_source_id.
    f.desk.store.tasks.insertTask(buildTaskRow({
      id: "tsk_legacy_unbound",
      project_id: f.prjB,
      title: "历史解绑单",
      status: "done",
      completed_at: now,
      owner_name: "人",
      reviewer_name: "人",
      external_ref: "github:o/r#99",
      external_source_id: "src_1",
      external_namespace: null,
      external_namespace_archived: null,
      created_at: now,
      updated_at: now,
    }));
    f.desk.store.tasks.updateTask("tsk_legacy_unbound", { status: "in_progress", updated_at: "2026-12-24T08:05:00.000Z" });
    expect(f.desk.store.tasks.getTask("tsk_legacy_unbound")?.external_namespace).toBeNull();

    // Cross-project move: active holder in prjB conflicts with moving active or done->reopen task into prjB.
    f.desk.store.tasks.insertTask(buildTaskRow({
      id: "tsk_b_holder",
      project_id: f.prjB,
      title: "B 项目持有者",
      status: "backlog",
      owner_name: "人",
      reviewer_name: "人",
      external_ref: "github:o/r#20",
      external_namespace: "src:s2",
      created_at: now,
      updated_at: now,
    }));
    f.desk.store.tasks.insertTask(buildTaskRow({
      id: "tsk_a_done",
      project_id: f.prjA,
      title: "A 项目已完成",
      status: "done",
      completed_at: now,
      owner_name: "人",
      reviewer_name: "人",
      external_ref: "github:o/r#20",
      external_namespace: "src:s2",
      created_at: now,
      updated_at: now,
    }));

    // Moving while remaining done succeeds without conflict and keeps external_namespace null.
    f.desk.store.tasks.updateTask("tsk_a_done", { project_id: f.prjB, updated_at: "2026-12-24T08:06:00.000Z" });
    expect(f.desk.store.tasks.getTask("tsk_a_done")).toMatchObject({
      project_id: f.prjB,
      status: "done",
      external_namespace: null,
      external_namespace_archived: "src:s2",
    });

    // Move back to prjA as done, then attempt cross-project move + reopen into prjB -> 409 zero writes!
    f.desk.store.tasks.updateTask("tsk_a_done", { project_id: f.prjA, updated_at: "2026-12-24T08:07:00.000Z" });
    expect(() =>
      f.desk.store.tasks.updateTask("tsk_a_done", {
        project_id: f.prjB,
        status: "in_progress",
        updated_at: "2026-12-24T08:08:00.000Z",
      }),
    ).toThrow(expect.objectContaining({ status: 409, code: "external_identity_conflict" }));
    expect(f.desk.store.tasks.getTask("tsk_a_done")).toMatchObject({
      project_id: f.prjA,
      status: "done",
      external_namespace: null,
      external_namespace_archived: "src:s2",
    });

    // Once prjB holder becomes done, cross-project move + reopen succeeds and restores occupancy!
    f.desk.store.tasks.updateTask("tsk_b_holder", { status: "done", completed_at: "2026-12-24T08:09:00.000Z", updated_at: "2026-12-24T08:09:00.000Z" });
    f.desk.store.tasks.updateTask("tsk_a_done", { project_id: f.prjB, status: "in_progress", updated_at: "2026-12-24T08:10:00.000Z" });
    expect(f.desk.store.tasks.getTask("tsk_a_done")).toMatchObject({
      project_id: f.prjB,
      status: "in_progress",
      external_namespace: "src:s2",
      external_namespace_archived: null,
    });
  });

  it("creates fresh tasks after done/closed, ignores comment_only on terminal tasks, and folds raced inserts into the active task", async () => {
    const f = await setupDesk();
    const srcRes = await f.post("/event-sources", {
      name: "通用源",
      sourceType: "generic",
      defaultProjectId: f.prjA,
      defaultTemplateId: f.tpl,
      autoStart: false,
      routingRules: [
        { match: { eventTypes: ["comment"] }, action: "comment_only" },
        { match: { eventTypes: ["open"] }, action: "create_or_update" },
      ],
    });
    const sourceId = ((await srcRes.json()) as { source: { id: string } }).source.id;

    // 1. Open creates task 1.
    const first = await ingestFromBody(f.desk.store, f.desk.engine, {
      sourceId,
      externalKey: "item-1",
      deliveryId: "d1",
      eventType: "open",
      title: "第一次失败",
    });
    expect(first.status).toBe("processed");
    const task1Id = first.task!.id;

    // 2. Mark task 1 done -> releases occupancy.
    f.desk.store.tasks.updateTask(task1Id, { status: "done", completed_at: new Date().toISOString(), updated_at: new Date().toISOString() });

    // 3. comment_only after done -> ignored, zero comments added to task 1.
    const commentIgnored = await ingestFromBody(f.desk.store, f.desk.engine, {
      sourceId,
      externalKey: "item-1",
      deliveryId: "d2",
      eventType: "comment",
      title: "迟到评论",
      body: "不应写入",
    });
    expect(commentIgnored.status).toBe("ignored");
    expect(commentIgnored.task).toBeNull();
    expect(f.desk.store.collaboration.listComments(task1Id)).toHaveLength(0);

    // 4. create_or_update after done -> creates independent task 2 without touching task 1.
    const second = await ingestFromBody(f.desk.store, f.desk.engine, {
      sourceId,
      externalKey: "item-1",
      deliveryId: "d3",
      eventType: "open",
      title: "第二次失败",
    });
    expect(second.status).toBe("processed");
    const task2Id = second.task!.id;
    expect(task2Id).not.toBe(task1Id);
    expect(f.desk.store.tasks.getTask(task1Id)).toMatchObject({ status: "done", external_namespace: null, external_namespace_archived: `src:${sourceId}` });
    expect(f.desk.store.tasks.getTask(task2Id)).toMatchObject({ status: "backlog", external_namespace: `src:${sourceId}`, external_namespace_archived: null });

    // 5. Simulate SQLITE_CONSTRAINT_UNIQUE inside claimInbound (miss twice: once in planInboundEvent, once in claimInbound).
    let misses = 2;
    const orig = f.desk.store.tasks.findTaskByExternalIdentity.bind(f.desk.store.tasks);
    f.desk.store.tasks.findTaskByExternalIdentity = (projectId, ns, ref) => {
      if (misses > 0) {
        misses -= 1;
        return null;
      }
      return orig(projectId, ns, ref);
    };
    const raced = await ingestFromBody(f.desk.store, f.desk.engine, {
      sourceId,
      externalKey: "item-1",
      deliveryId: "d4",
      eventType: "open",
      title: "并发竞态",
      body: "应该折叠进任务 2",
    });
    expect(raced.status).toBe("processed");
    expect(raced.task?.id).toBe(task2Id);
    expect(f.desk.store.collaboration.listComments(task2Id).some((c) => c.body.includes("应该折叠进任务 2"))).toBe(true);
  });

  it("unifies default-project cross-project lookup with dispatch provenance and rejects ambiguous targets with 409", async () => {
    const f = await setupDesk();
    const now = "2026-12-24T09:00:00.000Z";
    const ns = "direct:github";
    const ref = "github:org/repo#77";

    // Create a non-dispatched active task directly in prjA: must NOT be matched from DEFAULT_PROJECT_ID!
    f.desk.store.tasks.insertTask(buildTaskRow({
      id: "tsk_non_dispatched",
      project_id: f.prjA,
      title: "非分发任务",
      status: "in_progress",
      owner_name: "人",
      reviewer_name: "人",
      external_namespace: ns,
      external_ref: ref,
      created_at: now,
      updated_at: now,
    }));

    const dryExplicit = dryRunExternalEvent(f.desk.store, {
      sourceType: "github",
      externalKey: "org/repo#77",
      eventType: "issue.opened",
      title: "新单",
      projectId: DEFAULT_PROJECT_ID,
    });
    expect(dryExplicit.outcome).toBe("created_task");
    expect(dryExplicit.projectId).toBe(DEFAULT_PROJECT_ID);
    expect(dryExplicit.targetTaskId).toBeNull();

    // Add dispatch provenance stage (allow_agent_dispatch = 1) to tsk_non_dispatched -> now it IS matched!
    f.desk.store.db.prepare(
      `INSERT INTO task_stages(id, task_id, position, name, kind, allow_agent_dispatch, status, created_at, updated_at)
       VALUES ('tstg_disp_a', 'tsk_non_dispatched', 0, '分发', 'agent', 1, 'delivered', ?, ?)`,
    ).run(now, now);

    const dryExplicitHit = dryRunExternalEvent(f.desk.store, {
      sourceType: "github",
      externalKey: "org/repo#77",
      eventType: "issue.commented",
      title: "追评",
      projectId: DEFAULT_PROJECT_ID,
    });
    expect(dryExplicitHit.outcome).toBe("appended_comment");
    expect(dryExplicitHit.projectId).toBe(f.prjA);
    expect(dryExplicitHit.targetTaskId).toBe("tsk_non_dispatched");

    // Implicit dispatch fallback (no projectId) must match identically!
    const dryImplicitHit = dryRunExternalEvent(f.desk.store, {
      sourceType: "github",
      externalKey: "org/repo#77",
      eventType: "issue.commented",
      title: "追评",
    });
    expect(dryImplicitHit.outcome).toBe("appended_comment");
    expect(dryImplicitHit.projectId).toBe(f.prjA);
    expect(dryImplicitHit.targetTaskId).toBe("tsk_non_dispatched");

    // Insert a SECOND dispatched active task in prjB with same identity -> ambiguity 409!
    f.desk.store.tasks.insertTask(buildTaskRow({
      id: "tsk_dispatched_b",
      project_id: f.prjB,
      title: "B 分发任务",
      status: "in_progress",
      owner_name: "人",
      reviewer_name: "人",
      external_namespace: ns,
      external_ref: ref,
      created_at: now,
      updated_at: "2026-12-24T09:05:00.000Z",
    }));
    f.desk.store.db.prepare(
      `INSERT INTO task_stages(id, task_id, position, name, kind, allow_agent_dispatch, status, created_at, updated_at)
       VALUES ('tstg_disp_b', 'tsk_dispatched_b', 0, '分发', 'agent', 1, 'delivered', ?, ?)`,
    ).run(now, now);

    const dryAmbiguous = dryRunExternalEvent(f.desk.store, {
      sourceType: "github",
      externalKey: "org/repo#77",
      eventType: "issue.commented",
      title: "歧义",
      projectId: DEFAULT_PROJECT_ID,
    });
    expect(dryAmbiguous.outcome).toBe("error");
    expect(dryAmbiguous.error).toContain("tsk_dispatched_b");
    expect(dryAmbiguous.error).toContain("tsk_non_dispatched");
    expect(f.desk.store.events.listExternalEvents({ limit: 10 })).toHaveLength(0);

    const realAmbiguous = await f.post("/events/ingest", {
      sourceType: "github",
      externalKey: "org/repo#77",
      deliveryId: "ambig-1",
      eventType: "issue.commented",
      title: "歧义实投",
      projectId: DEFAULT_PROJECT_ID,
    });
    expect(realAmbiguous.status).toBe(409);
    const errBody = await realAmbiguous.json() as { error: { code: string; message: string } };
    expect(errBody.error.code).toBe("ambiguous_external_target");
    expect(errBody.error.message).toContain("tsk_dispatched_b");
    expect(errBody.error.message).toContain("tsk_non_dispatched");

    const storedEvents = f.desk.store.events.listExternalEvents({ limit: 10 });
    expect(storedEvents).toHaveLength(1);
    expect(storedEvents[0]).toMatchObject({
      status: "error",
      task_id: null,
    });
    expect(storedEvents[0]?.error).toContain("tsk_dispatched_b");

    // Closing one of the two resolves ambiguity!
    f.desk.store.tasks.updateTask("tsk_dispatched_b", {
      status: "closed",
      workflow_state: "closed",
      closed_at: "2026-12-24T09:10:00.000Z",
      closed_by: "人",
      close_reason: "重复",
      updated_at: "2026-12-24T09:10:00.000Z",
    });
    const resolved = await ingestExternalEvent(f.desk.store, { startWorkflow: async () => undefined } as unknown as WorkflowEngine, {
      sourceId: null,
      sourceType: "github",
      externalKey: "org/repo#77",
      deliveryId: "ambig-2",
      eventType: "issue.commented",
      title: "解除歧义",
      body: "精准命中",
      externalUrl: "",
      author: "alice",
      labels: [],
      priority: null,
      projectId: DEFAULT_PROJECT_ID,
      templateId: null,
      autoStart: false,
      payload: {},
    });
    expect(resolved.status).toBe("processed");
    expect(resolved.task?.id).toBe("tsk_non_dispatched");
  });

  it("allows dispatch_task to route into a project that only has historical done/closed tasks with the same external key", async () => {
    const f = await setupDesk();
    const now = "2026-12-24T10:00:00.000Z";
    const ns = "direct:github";
    const ref = "github:org/repo#88";

    // Historical done task in prjA (no active occupancy).
    f.desk.store.tasks.insertTask(buildTaskRow({
      id: "tsk_hist_done",
      project_id: f.prjA,
      title: "历史已完成",
      status: "done",
      completed_at: now,
      owner_name: "人",
      reviewer_name: "人",
      external_namespace: ns,
      external_ref: ref,
      created_at: now,
      updated_at: now,
    }));

    // Enable dispatch config with valid host/cwd/model.
    const adminRes = await f.post("/tokens", { name: "管理" });
    const admin = ((await adminRes.json()) as { secret: string }).secret;
    await f.desk.app.request("http://localhost/api/settings/dispatch", authed(f.auth, {
      method: "PATCH",
      body: JSON.stringify({
        version: 0,
        enabled: true,
        connectionId: f.connectionId,
        cwd: "/work/a",
        modelCandidates: [{ provider: "omp/viate/grok-4.7" }],
      }),
    }));
    await f.post(`/connections/${f.connectionId}/watch`, {});

    const ing = await f.desk.app.request("http://localhost/api/agent/v1/events/ingest", {
      method: "POST",
      headers: { authorization: `Bearer ${admin}`, "content-type": "application/json" },
      body: JSON.stringify({
        sourceType: "github",
        externalKey: "org/repo#88",
        eventType: "issue.opened",
        title: "再次打开",
        autoStart: true,
      }),
    });
    expect(ing.status).toBe(200);
    const taskId = ((await ing.json()) as { task: { id: string } }).task.id;
    const runId = f.desk.store.tasks.getTask(taskId)!.current_run_id!;
    const dispatchRes = await f.desk.app.request(`http://localhost/api/agent/v1/tasks/${taskId}/dispatch`, {
      method: "POST",
      headers: { authorization: `Bearer ${admin}`, "content-type": "application/json" },
      body: JSON.stringify({
        action: "route_project_template",
        projectId: f.prjA,
        templateId: f.tpl,
        expectedRunId: runId,
        reason: "route to project A despite historical done task",
      }),
    });
    expect(dispatchRes.status).toBe(200);
    expect(f.desk.store.tasks.getTask(taskId)?.project_id).toBe(f.prjA);
  });
});
