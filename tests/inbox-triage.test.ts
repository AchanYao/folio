import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { FOLIO_LANGUAGE_HEADER } from "../shared/dto/common.js";
import type { InboxItemDto } from "../shared/dto/inbox.js";
import type { TaskStatus, WorkflowState } from "../shared/vocab.js";
import type { FolioStore } from "../server/store/index.js";
import type { TaskStageRow } from "../server/store/workflow.js";
import type { StageRunRow } from "../server/store/stage-runs.js";
import type { DispatchRow } from "../server/store/tasks.js";
import { buildInbox } from "../server/domain/inbox.js";
import type { OpenedFolio } from "../server/open.js";
import { authed, boot, cleanup, login } from "./helpers.js";

const start = "2026-10-12T06:00:00.000Z";
const old = "2026-10-12T05:00:00.000Z";
const long = "2026-10-12T07:00:00.000Z";
const recent = "2026-10-12T11:50:00.000Z";
const edited = "2026-10-12T12:01:00.000Z";

describe("attention inbox triage", () => {
  let desk: OpenedFolio & { root: string; passphrase: string };
  let store: FolioStore;

  beforeEach(async () => {
    desk = await boot();
    store = desk.store;
    store.tasks.insertProject({ id: "prj_inbox", name: "Triage", summary: "", created_at: start, updated_at: start });
  });

  afterEach(async () => {
    await desk.close();
    await cleanup(desk.root);
  });

  function task(id: string, status: TaskStatus = "in_progress", workflow_state: WorkflowState = "idle", max_rejects = 3, created_at = start) {
    store.tasks.insertTask({ id, project_id: "prj_inbox", title: id, description: "", status, owner_type: "human", owner_name: "Owner", owner_agent_key: null,
      reviewer_name: "Reviewer", next_action: "", acceptance_criteria: "", created_at, updated_at: edited, workflow_state, max_rejects });
  }

  function run(id: string, status: StageRunRow["status"], patch: Partial<StageRunRow> = {}, kind: TaskStageRow["kind"] = "agent") {
    const stage = `stage-${id}`;
    const runId = `run-${id}`;
    store.db.prepare(`INSERT INTO task_stages (id, task_id, position, kind, name, status, auto_advance, created_at, updated_at)
      VALUES (?, ?, 0, ?, 'Workflow stage', ?, 0, ?, ?)`).run(stage, id, kind, status === "delivered" ? "delivered" : "active", start, start);
    store.db.prepare(`INSERT INTO stage_runs (id, task_id, task_stage_id, kind, status, attempt, started_at, updated_at)
      VALUES (?, ?, ?, ?, ?, 1, ?, ?)`).run(runId, id, stage, kind, status, start, recent);
    if (Object.keys(patch).length) store.runs.updateStageRun(runId, { ...patch, updated_at: patch.updated_at ?? recent });
    store.tasks.updateTask(id, { current_run_id: runId, current_stage_id: stage, updated_at: edited });
    return stage;
  }

  function event(id: string, kind: string, at: string) {
    store.collaboration.insertActivity({ id: `${id}-${kind}-${at}`, task_id: id, kind, body: "", actor_type: "system", actor_name: "Folio", created_at: at });
  }

  function dispatch(id: string, state: DispatchRow["state"], at: string, title: string) {
    store.tasks.insertDispatch({ id: `${id}-${at}`, task_id: id, state, agent_title: title, agent_id: "agent", connection_id: "preview",
      idempotency_key: `${id}-${at}`, message_id: `${id}-${at}`, prompt: "", created_at: start, updated_at: at,
      paseo_status: null, last_message: null, error: null, allow_interrupt: 0 });
  }

  function link(from: string, to: string, unlock: string | null = null, relation: "blocks" | "relates_to" = "blocks") {
    store.tasks.insertTaskLink({ id: `${from}-${to}`, source_task_id: from, target_task_id: to, unlock_stage_id: unlock, relation, created_by: "Owner", created_at: start });
  }

  it("returns the same nine reasons and ordered items through human HTTP, Agent REST and MCP without changing language behavior", async () => {
    task("permission", "blocked", "blocked");
    run("permission", "running", { paseo_agent_title: "Permission session" });
    event("permission", "permission", long);
    task("outage", "blocked", "blocked");
    run("outage", "running", { paseo_unreachable_at: start, paseo_agent_title: "Offline session" });
    task("upstream", "closed", "closed");
    store.tasks.updateTask("upstream", { closed_at: old, updated_at: edited });
    task("dependent", "backlog", "waiting_dependencies");
    link("upstream", "dependent");
    task("blocked", "blocked");
    event("blocked", "human_blocked", long);
    task("failed", "blocked", "failed");
    run("failed", "error", { finished_at: start });
    task("error", "in_progress", "awaiting_delivery");
    run("error", "awaiting_delivery", { error: "disk full" });
    event("error", "execution_error", old); // previous attempt; must not mask fallback
    task("check", "in_progress", "running");
    run("check", "starting", { spawn_nonce: "original", unreconciled_nonce: "original" });
    event("check", "spawn_unreconciled", long);
    task("delivery", "in_progress", "awaiting_delivery");
    run("delivery", "awaiting_delivery");
    event("delivery", "awaiting_delivery", long);
    event("delivery", "paseo_runtime_collected", recent);
    task("human", "awaiting_review", "waiting_human");
    run("human", "waiting_human", {}, "human_only");
    task("parked", "awaiting_review", "waiting_human");
    run("parked", "waiting_human", { auto_reject_parked: 1 });
    event("parked", "auto_reject_limited", recent);
    task("review", "awaiting_review");
    dispatch("review", "turn_finished", long, "Old turn");
    dispatch("review", "turn_finished", recent, "Latest turn");
    task("done", "done", "failed");

    const auth = await login(desk.app, desk.passphrase);
    const token = await desk.app.request("http://localhost/api/tokens", authed(auth, { method: "POST", body: '{"name":"Inbox contract"}' }));
    expect(token.status).toBe(201);
    const headers = { authorization: `Bearer ${((await token.json()) as { secret: string }).secret}`, "content-type": "application/json", [FOLIO_LANGUAGE_HEADER]: "en" };
    const human = (language?: string) => desk.app.request("http://localhost/api/inbox", authed(auth, { headers: language ? { [FOLIO_LANGUAGE_HEADER]: language } : {} }));
    const [legacy, zh, en, rest] = await Promise.all([human(), human("zh-CN"), human("en"), desk.app.request("http://localhost/api/agent/v1/inbox", { headers })]);
    const [plain, chinese, english, agent] = await Promise.all([legacy, zh, en, rest].map(async (response) => {
      expect(response.status).toBe(200);
      return (await response.json() as { items: InboxItemDto[] }).items;
    }));
    const mcp = await desk.app.request("http://localhost/api/agent/v1/mcp", { method: "POST", headers, body: JSON.stringify({
      jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "get_inbox", arguments: {} },
    }) });
    expect(mcp.status).toBe(200);
    const rpc = await mcp.json() as { result: { isError?: boolean; content: [{ text: string }] } };
    expect(rpc.result.isError).not.toBe(true);
    const stripHumanOnly = ({ detailByLanguage: _detailByLanguage, permissionContext: _permissionContext, ...item }: InboxItemDto) => {
      void _detailByLanguage;
      void _permissionContext;
      return item;
    };
    expect(JSON.parse(rpc.result.content[0].text)).toEqual({
      items: english.map(stripHumanOnly),
    });
    expect(agent).toEqual(english.map(stripHumanOnly));
    expect(agent.some((item) => "permissionContext" in item)).toBe(false);
    expect(plain.map(({ taskId, reason, waitingSince }) => [taskId, reason, waitingSince])).toEqual([
      ["dependent", "upstream_closed", old], ["outage", "paseo_unreachable", start], ["permission", "permission", long],
      ["failed", "workflow_failed", start], ["blocked", "blocked", long], ["error", "execution_error", recent],
      ["check", "needs_check", long], ["delivery", "awaiting_delivery", recent],
      ["parked", "awaiting_review", recent], ["human", "awaiting_review", start], ["review", "awaiting_review", recent],
    ]);
    expect(plain[1]).toMatchObject({ taskId: "outage", title: "outage", projectName: "Triage", status: "blocked", updatedAt: edited,
      stageKind: "agent", stageName: "Workflow stage", workflowState: "blocked", waitingActor: { kind: "stage_agent", label: "Offline session" } });
    expect(plain.at(-2)?.waitingActor).toEqual({ kind: "human_stage", label: "Workflow stage" });
    expect(plain.at(-1)).toMatchObject({ waitingActor: { kind: "system", label: null }, detail: "等待人工验收。回合结束不等于通过。" });
    expect(english.at(-1)?.detail).toBe("Waiting for human acceptance. A finished turn is not an approval.");
    for (const [index, item] of plain.entries()) {
      expect(item).not.toHaveProperty("detailByLanguage");
      expect(item).toMatchObject({ priority: "none", blockedDependentsCount: 0, blockedDependents: [], rejectRisk: { count: 0, softLimit: 3, hardLimit: 6, parked: item.taskId === "parked" }, waitingActor: { kind: expect.any(String) } });
      const { detail, detailByLanguage, ...fields } = english[index]!;
      expect({ ...fields, detail: item.detail }).toEqual(item);
      expect(detail).toBe(detailByLanguage?.en);
      expect(detail).not.toBe(item.detail);
      expect(chinese[index]).toEqual({ ...item, detailByLanguage });
      expect(detailByLanguage?.["zh-CN"]).toBe(item.detail);
    }
  });

  it("applies each priority key in order and previews only direct, unmet, live dependents", () => {
    task("rank-first", "blocked");
    for (const id of ["parked", "impact", "hard", "soft-more", "soft-less", "none-a", "none-b", "none-new", "invalid"]) {
      if (id === "parked") {
        task(id, "awaiting_review", "waiting_human", 0);
        run(id, "waiting_human", { auto_reject_parked: 1 });
      } else {
        task(id, "awaiting_review", id === "impact" ? "waiting_human" : "idle", id === "impact" ? 0 : 3);
        const stamp = id === "invalid" ? "not a date" : id === "none-new" ? recent : long;
        if (id === "impact") {
          run(id, "delivered", { finished_at: start, paseo_agent_title: "Delivery session" });
          event(id, "stage_delivered", recent);
          store.tasks.updateTask(id, { auto_reject_count: 7, updated_at: edited });
        } else {
          dispatch(id, "turn_finished", stamp, "Legacy worker");
        }
      }
    }
    for (const [id, count] of [["hard", 6], ["soft-more", 5], ["soft-less", 3]] as const) store.tasks.updateTask(id, { auto_reject_count: count, updated_at: edited });
    for (const id of ["d-z", "d-b", "d-a", "d-c", "unlocked", "done", "closed", "transitive", "related"]) {
      task(id, id === "done" ? "done" : id === "closed" ? "closed" : "backlog", "idle", 3, id === "d-z" ? old : start);
    }
    store.tasks.updateTask("closed", { closed_at: old, updated_at: edited });
    for (const id of ["d-b", "d-c", "d-a", "d-z", "closed", "done"]) link("impact", id);
    link("impact", "unlocked", "stage-impact");
    link("impact", "related", null, "relates_to");
    link("d-z", "transitive");

    const items = buildInbox(store);
    expect(items.map(({ taskId }) => taskId)).toEqual(["rank-first", "parked", "impact", "hard", "soft-more", "soft-less", "none-a", "none-b", "none-new", "invalid"]);
    expect(items[1]?.rejectRisk).toEqual({ count: 0, softLimit: 0, hardLimit: 0, parked: true, level: "hard_limit" });
    expect(items[2]).toMatchObject({ waitingSince: recent, waitingActor: { kind: "stage_agent", label: "Delivery session" },
      rejectRisk: { count: 7, softLimit: 0, hardLimit: 0, parked: false, level: "none" }, blockedDependentsCount: 4,
      blockedDependents: ["d-z", "d-a", "d-b"].map((id) => ({ taskId: id, title: id, unlockStageName: null })),
    });
    expect(items.slice(3, 6).map(({ rejectRisk: { level } }) => level)).toEqual(["hard_limit", "soft_limit", "soft_limit"]);
    expect(items[6]?.waitingSince).toBe(long);
    expect(items[8]?.waitingSince).toBe(recent);
  });

  it("orders by task priority inside a reason rank without overriding higher urgency or secondary triage keys", async () => {
    task("rank0-none", "blocked", "blocked");
    run("rank0-none", "running", { paseo_agent_title: "Permission session" });
    event("rank0-none", "permission", recent);

    task("rev-urgent", "awaiting_review", "waiting_human");
    run("rev-urgent", "waiting_human", {}, "human_only");
    store.tasks.updateTask("rev-urgent", { priority: "urgent", updated_at: edited });

    task("rev-high-parked", "awaiting_review", "waiting_human", 0);
    run("rev-high-parked", "waiting_human", { auto_reject_parked: 1 });
    store.tasks.updateTask("rev-high-parked", { priority: "high", updated_at: edited });

    task("rev-high-impact", "awaiting_review", "idle", 3);
    dispatch("rev-high-impact", "turn_finished", recent, "Impact worker");
    store.tasks.updateTask("rev-high-impact", { priority: "high", updated_at: edited });

    task("rev-high-hard", "awaiting_review", "idle", 3);
    dispatch("rev-high-hard", "turn_finished", recent, "Hard worker");
    store.tasks.updateTask("rev-high-hard", { priority: "high", auto_reject_count: 6, updated_at: edited });

    task("rev-high-old", "awaiting_review", "idle", 3);
    dispatch("rev-high-old", "turn_finished", old, "Older worker");
    store.tasks.updateTask("rev-high-old", { priority: "high", updated_at: edited });

    task("rev-high-new", "awaiting_review", "idle", 3);
    dispatch("rev-high-new", "turn_finished", recent, "Newer worker");
    store.tasks.updateTask("rev-high-new", { priority: "high", updated_at: old });

    task("rev-medium", "awaiting_review", "idle", 3);
    dispatch("rev-medium", "turn_finished", old, "Medium worker");
    store.tasks.updateTask("rev-medium", { priority: "medium", updated_at: edited });

    task("rev-low", "awaiting_review", "idle", 3);
    dispatch("rev-low", "turn_finished", old, "Low worker");
    store.tasks.updateTask("rev-low", { priority: "low", updated_at: edited });

    task("rev-none-parked", "awaiting_review", "waiting_human", 0);
    run("rev-none-parked", "waiting_human", { auto_reject_parked: 1 });

    task("rev-none-impact", "awaiting_review", "idle", 3);
    dispatch("rev-none-impact", "turn_finished", old, "None impact worker");

    task("rev-none-hard", "awaiting_review", "idle", 3);
    dispatch("rev-none-hard", "turn_finished", old, "None hard worker");
    store.tasks.updateTask("rev-none-hard", { auto_reject_count: 6, updated_at: edited });

    for (const id of ["dep-1", "dep-2", "dep-3", "dep-4"]) task(id, "backlog");
    link("rev-high-impact", "dep-1");
    link("rev-high-impact", "dep-2");
    link("rev-none-impact", "dep-3");
    link("rev-none-impact", "dep-4");

    const built = buildInbox(store);
    expect(built.map(({ taskId, priority }) => [taskId, priority])).toEqual([
      ["rank0-none", "none"],
      ["rev-urgent", "urgent"],
      ["rev-high-parked", "high"],
      ["rev-high-impact", "high"],
      ["rev-high-hard", "high"],
      ["rev-high-old", "high"],
      ["rev-high-new", "high"],
      ["rev-medium", "medium"],
      ["rev-low", "low"],
      ["rev-none-parked", "none"],
      ["rev-none-impact", "none"],
      ["rev-none-hard", "none"],
    ]);

    const auth = await login(desk.app, desk.passphrase);
    const token = await desk.app.request("http://localhost/api/tokens", authed(auth, { method: "POST", body: '{"name":"Priority contract"}' }));
    expect(token.status).toBe(201);
    const headers = { authorization: `Bearer ${((await token.json()) as { secret: string }).secret}`, "content-type": "application/json", [FOLIO_LANGUAGE_HEADER]: "en" };
    const [humanPlain, humanZh, humanEn, agentRest, mcpRes] = await Promise.all([
      desk.app.request("http://localhost/api/inbox", authed(auth)),
      desk.app.request("http://localhost/api/inbox", authed(auth, { headers: { [FOLIO_LANGUAGE_HEADER]: "zh-CN" } })),
      desk.app.request("http://localhost/api/inbox", authed(auth, { headers: { [FOLIO_LANGUAGE_HEADER]: "en" } })),
      desk.app.request("http://localhost/api/agent/v1/inbox", { headers }),
      desk.app.request("http://localhost/api/agent/v1/mcp", { method: "POST", headers, body: JSON.stringify({
        jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "get_inbox", arguments: {} },
      }) }),
    ]);
    for (const res of [humanPlain, humanZh, humanEn, agentRest, mcpRes]) expect(res.status).toBe(200);
    const plainItems = (await humanPlain.json() as { items: InboxItemDto[] }).items;
    const zhItems = (await humanZh.json() as { items: InboxItemDto[] }).items;
    const enItems = (await humanEn.json() as { items: InboxItemDto[] }).items;
    const restItems = (await agentRest.json() as { items: InboxItemDto[] }).items;
    const mcpPayload = await mcpRes.json() as { result: { content: [{ text: string }] } };
    const mcpItems = (JSON.parse(mcpPayload.result.content[0].text) as { items: InboxItemDto[] }).items;
    const englishPlain = buildInbox(store, "en", { includeTranslations: false });
    expect(plainItems.map(({ permissionContext: _permissionContext, ...item }) => {
      void _permissionContext;
      return item;
    })).toEqual(built);
    expect(restItems).toEqual(englishPlain);
    expect(mcpItems).toEqual(englishPlain);
    expect(zhItems.map(({ taskId, priority }) => [taskId, priority])).toEqual(built.map(({ taskId, priority }) => [taskId, priority]));
    expect(enItems.map(({ taskId, priority }) => [taskId, priority])).toEqual(built.map(({ taskId, priority }) => [taskId, priority]));
  });

  it("uses the oldest matching dispatch and the earliest closure that still blocks", () => {
    task("legacy-permission");
    dispatch("legacy-permission", "permission", recent, "New dispatch");
    dispatch("legacy-permission", "permission", long, "Old dispatch");
    dispatch("legacy-permission", "error", old, "Wrong reason");
    task("legacy-check");
    dispatch("legacy-check", "timeout", long, "Older timeout");
    dispatch("legacy-check", "unknown", recent, "New uncertainty");
    task("follower", "backlog", "waiting_dependencies");
    for (const [id, at] of [["later-closed", recent], ["first-closed", long], ["closed-after-unlock", old]] as const) {
      task(id, "closed", "closed");
      const unlock = id === "closed-after-unlock" ? run(id, "delivered") : null;
      store.tasks.updateTask(id, { closed_at: at, updated_at: edited });
      link(id, "follower", unlock);
    }
    expect(buildInbox(store)).toMatchObject([
      { taskId: "follower", reason: "upstream_closed", waitingSince: long },
      { taskId: "legacy-permission", reason: "permission", waitingSince: long, waitingActor: { kind: "dispatch_agent", label: "Old dispatch" } },
      { taskId: "legacy-check", reason: "needs_check", waitingSince: long, waitingActor: { kind: "dispatch_agent", label: "Older timeout" } },
    ]);
  });
});
