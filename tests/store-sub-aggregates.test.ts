import { afterEach, expect, it } from "vitest";
import { buildEventRunSummary } from "@shared/event-run-summary.js";
import { MODEL_SWITCH_EVENT_LIMIT } from "@shared/model-switch.js";
import { DEFAULT_PROJECT_ID } from "@shared/default-project.js";
import { FolioStore } from "../server/store/index.js";
import { buildTaskRow } from "../server/domain/tasks/factory.js";
import { AdminAuditStore } from "../server/store/audit.js";
import { EventsStore, type EventSourceRow, type ExternalEventRow } from "../server/store/events.js";
import { ModelSwitchStore } from "../server/store/model-switch.js";
import { ScheduleImportsStore } from "../server/store/schedule-imports.js";
import { SettingsStore } from "../server/store/settings.js";
import { SetupProposalsStore, type SetupProposalRow } from "../server/store/setup-proposals.js";
import { SharesStore, type TaskShareLinkRow } from "../server/store/shares.js";

const now = "2026-01-01T00:00:00.000Z";

const removedMethods = [
  "getSetting",
  "setSetting",
  "listEventSources",
  "getEventSource",
  "insertEventSource",
  "updateEventSource",
  "deleteEventSource",
  "findExternalEventByNamespace",
  "insertExternalEvent",
  "setExternalEventStart",
  "markLaunchingEventsStarted",
  "closePendingExternalStarts",
  "listPendingExternalStarts",
  "listExternalEventsByStart",
  "getExternalEvent",
  "listExternalEvents",
  "latestSetupProposal",
  "getSetupProposal",
  "insertSetupProposal",
  "supersedeOpenSetupProposals",
  "claimSetupProposal",
  "updateSetupProposal",
  "insertTaskShareLink",
  "listTaskShareLinks",
  "getTaskShareLink",
  "findTaskShareLinkByHash",
  "revokeTaskShareLink",
  "deleteAllTaskShareLinks",
  "getScheduleRunImport",
  "listScheduleRunImports",
  "insertScheduleRunImport",
] as const;

const open: FolioStore[] = [];

afterEach(() => {
  while (open.length) open.pop()?.close();
});

function newDesk(): FolioStore {
  const desk = new FolioStore(":memory:");
  open.push(desk);
  return desk;
}

function source(overrides: Partial<EventSourceRow> & { id: string }): EventSourceRow {
  return {
    name: overrides.id,
    source_type: "webhook",
    enabled: 1,
    default_project_id: null,
    default_template_id: null,
    auto_start: 0,
    routing_rules_json: "[]",
    created_at: now,
    updated_at: now,
    ...overrides,
  };
}

function event(overrides: Partial<ExternalEventRow> & { id: string }): ExternalEventRow {
  return {
    source_id: null,
    source_namespace: "src",
    source_type: "webhook",
    external_key: overrides.id,
    delivery_id: null,
    event_type: "issue",
    title: overrides.id,
    body: "",
    external_url: "",
    author: "a",
    labels_json: "[]",
    payload_json: "{}",
    task_id: null,
    status: "processed",
    start_status: "not_requested",
    error: null,
    run_summary_json: null,
    created_at: now,
    ...overrides,
  };
}

function share(overrides: Partial<TaskShareLinkRow> & { id: string }): TaskShareLinkRow {
  return {
    task_id: "tsk_share",
    token_hash: `hash_${overrides.id}`,
    include_comments: 1,
    include_workflow: 0,
    expires_at: "2026-02-01T00:00:00.000Z",
    revoked_at: null,
    created_at: now,
    ...overrides,
  };
}

function proposal(overrides: Partial<SetupProposalRow> & { id: string; revision: number }): SetupProposalRow {
  return {
    task_id: "tsk_setup",
    stage_run_id: null,
    status: "pending_confirmation",
    summary: "方案",
    payload_json: "{}",
    selection_json: null,
    results_json: null,
    submitted_by_type: "agent",
    submitted_by_name: "agent",
    applied_by_name: null,
    applied_at: null,
    created_at: now,
    updated_at: now,
    ...overrides,
  };
}

function storeTask(desk: FolioStore, id: string): void {
  desk.tasks.ensureDefaultProject();
  desk.tasks.insertTask(buildTaskRow({
    id,
    project_id: DEFAULT_PROJECT_ID,
    title: id,
    owner_name: "人",
    reviewer_name: "人",
    created_at: now,
    updated_at: now,
  }));
}

it("mounts the remaining aggregates on the store and drops every old method", () => {
  const desk = newDesk();
  for (const name of removedMethods) expect(name in desk).toBe(false);
  expect(desk.settings).toBeInstanceOf(SettingsStore);
  expect(desk.events).toBeInstanceOf(EventsStore);
  expect(desk.modelSwitch).toBeInstanceOf(ModelSwitchStore);
  expect(desk.shares).toBeInstanceOf(SharesStore);
  expect(desk.setupProposals).toBeInstanceOf(SetupProposalsStore);
  expect(desk.scheduleImports).toBeInstanceOf(ScheduleImportsStore);
  expect(desk.audit).toBeInstanceOf(AdminAuditStore);
});

it("reads and overwrites settings", () => {
  const desk = newDesk();
  expect(desk.settings.getSetting("human_name")).toBeNull();
  desk.settings.setSetting("human_name", "阿婵");
  expect(desk.settings.getSetting("human_name")).toBe("阿婵");
  desk.settings.setSetting("human_name", "阿 婵");
  expect(desk.settings.getSetting("human_name")).toBe("阿 婵");
});

it("keeps event sources and events together", () => {
  const desk = newDesk();
  desk.events.insertEventSource(source({ id: "src_1" }));
  expect(desk.events.getEventSource("src_1")?.name).toBe("src_1");
  desk.events.updateEventSource({ ...desk.events.getEventSource("src_1")!, name: "改名", updated_at: "2026-01-02T00:00:00.000Z" });
  expect(desk.events.listEventSources().map((row) => row.name)).toEqual(["改名"]);

  desk.events.insertExternalEvent(event({ id: "evt_1", source_id: "src_1", delivery_id: "d1" }));
  expect(desk.events.findExternalEventByNamespace("src", "d1")?.id).toBe("evt_1");
  expect(desk.events.findExternalEventByNamespace("src", "d2")).toBeNull();
  expect(desk.events.getExternalEvent("evt_1")?.title).toBe("evt_1");
  expect(desk.events.listExternalEvents({ sourceId: "src_1", limit: 5 })).toHaveLength(1);
  expect(desk.events.listExternalEvents({ sourceId: "src_2", limit: 5 })).toHaveLength(0);
  expect(desk.events.listExternalEvents({ status: "processed", limit: 5 })).toHaveLength(1);

  desk.events.deleteEventSource("src_1");
  expect(desk.events.getEventSource("src_1")).toBeNull();
  expect(desk.events.listEventSources()).toEqual([]);
});

it("walks external event start states, refreshing the run summary and its activity text", () => {
  const desk = newDesk();
  storeTask(desk, "tsk_evt");
  const summary = buildEventRunSummary({
    outcome: "created_task",
    matchedRuleIndex: 0,
    matchedRuleAction: "create_or_update",
    taskId: "tsk_evt",
    startStatus: "pending",
    templateId: "tpl_1",
  });
  desk.events.insertExternalEvent(event({ id: "evt_pending", task_id: "tsk_evt", start_status: "pending", run_summary_json: JSON.stringify(summary) }));
  desk.events.insertExternalEvent(event({ id: "evt_other", task_id: null, start_status: "pending" }));
  desk.collaboration.insertActivity({
    id: "act_1",
    task_id: "tsk_evt",
    actor_type: "agent",
    actor_name: "agent",
    kind: "event_ingested",
    body: summary.summaryText,
    created_at: now,
  });

  expect(desk.events.listPendingExternalStarts().map((row) => row.id)).toEqual(["evt_pending"]);
  expect(desk.events.listExternalEventsByStart("pending").map((row) => row.id)).toEqual(["evt_other", "evt_pending"]);

  desk.events.setExternalEventStart("evt_pending", "launching", null);
  expect(desk.events.listExternalEventsByStart("launching").map((row) => row.id)).toEqual(["evt_pending"]);

  desk.events.markLaunchingEventsStarted("tsk_evt", "started");
  const started = desk.events.getExternalEvent("evt_pending");
  expect(started?.start_status).toBe("started");
  const refreshed = JSON.parse(started?.run_summary_json ?? "{}") as { summaryText: string };
  expect(refreshed.summaryText).not.toBe(summary.summaryText);
  expect(desk.collaboration.listActivity("tsk_evt")[0].body).toBe(refreshed.summaryText);

  desk.events.setExternalEventStart("evt_other", "pending", null);
  desk.events.closePendingExternalStarts("tsk_evt");
  expect(desk.events.getExternalEvent("evt_pending")?.start_status).toBe("started");
});

it("closes pending external starts of a task when the task closes", () => {
  const desk = newDesk();
  storeTask(desk, "tsk_evt");
  desk.events.insertExternalEvent(event({ id: "evt_a", task_id: "tsk_evt", start_status: "pending" }));
  desk.events.insertExternalEvent(event({ id: "evt_b", task_id: "tsk_evt", start_status: "launching" }));
  desk.events.insertExternalEvent(event({ id: "evt_c", task_id: "tsk_evt", start_status: "started" }));
  desk.events.closePendingExternalStarts("tsk_evt");
  expect(desk.events.getExternalEvent("evt_a")?.start_status).toBe("failed");
  expect(desk.events.getExternalEvent("evt_a")?.error).toBe("任务已关闭。");
  expect(desk.events.getExternalEvent("evt_b")?.start_status).toBe("failed");
  expect(desk.events.getExternalEvent("evt_c")?.start_status).toBe("started");
});

it("upserts, filters, and clears model switch cooldowns", () => {
  const desk = newDesk();
  desk.modelSwitch.upsertCooldown({ provider: "a", failedAt: now, expiresAt: "2026-01-01T01:00:00.000Z", ruleId: "r1", reason: "first" });
  desk.modelSwitch.upsertCooldown({ provider: "a", failedAt: now, expiresAt: "2026-01-01T02:00:00.000Z", ruleId: null, reason: "second" });
  desk.modelSwitch.upsertCooldown({ provider: "b", failedAt: now, expiresAt: "2025-12-31T00:00:00.000Z", ruleId: null, reason: "expired" });
  desk.modelSwitch.upsertCooldown({ provider: "", failedAt: now, expiresAt: "2026-01-01T03:00:00.000Z", ruleId: null, reason: "ignored" });

  const live = desk.modelSwitch.listCooldowns("2026-01-01T00:30:00.000Z");
  expect(live).toEqual([{ provider: "a", failed_at: now, expires_at: "2026-01-01T02:00:00.000Z", rule_id: null, reason: "second" }]);
  expect(desk.modelSwitch.clearCooldowns("a")).toBe(1);
  expect(desk.modelSwitch.listCooldowns("2026-01-01T00:30:00.000Z")).toEqual([]);
  expect(desk.modelSwitch.clearCooldowns(null)).toBe(1);
});

it("filters model switch events and trims them to the retention limit", () => {
  const desk = newDesk();
  const base = {
    taskId: "tsk_switch",
    stageName: "实现",
    fromProvider: "p1",
    toProvider: "p2",
    source: "fault",
    mode: null,
    ruleId: null,
    ruleName: null,
    reasonCode: "timeout",
    errorExcerpt: "x",
  } as const;
  desk.modelSwitch.insertEvent({ ...base, outcome: "switched" }, now);
  desk.modelSwitch.insertEvent({ ...base, outcome: "failed", taskId: null }, "2026-01-01T00:00:01.000Z");

  expect(desk.modelSwitch.listEvents({ outcome: "switched", taskId: "", limit: 10 }).map((row) => row.outcome)).toEqual(["switched"]);
  expect(desk.modelSwitch.listEvents({ outcome: "", taskId: "tsk_switch", limit: 10 }).map((row) => row.outcome)).toEqual(["switched"]);
  expect(desk.modelSwitch.listEvents({ outcome: "", taskId: "", limit: 10 })).toHaveLength(2);

  for (let index = 0; index < MODEL_SWITCH_EVENT_LIMIT + 3; index += 1) {
    desk.modelSwitch.insertEvent({ ...base, outcome: "switched" }, `2026-01-02T00:00:${String(index % 60).padStart(2, "0")}.000Z`);
  }
  expect(desk.modelSwitch.listEvents({ outcome: "", taskId: "", limit: 100 })).toHaveLength(100);
  const rows = desk.db.prepare("SELECT COUNT(*) AS n FROM model_switch_events").get() as { n: number };
  expect(rows.n).toBe(MODEL_SWITCH_EVENT_LIMIT);
});

it("keeps share links with hash lookup and idempotent revocation", () => {
  const desk = newDesk();
  storeTask(desk, "tsk_share");
  storeTask(desk, "tsk_other");
  desk.shares.insertTaskShareLink(share({ id: "shr_1", created_at: "2026-01-01T00:00:00.000Z" }));
  desk.shares.insertTaskShareLink(share({ id: "shr_2", created_at: "2026-01-02T00:00:00.000Z" }));
  desk.shares.insertTaskShareLink(share({ id: "shr_3", task_id: "tsk_other" }));

  expect(desk.shares.listTaskShareLinks("tsk_share").map((row) => row.id)).toEqual(["shr_2", "shr_1"]);
  expect(desk.shares.findTaskShareLinkByHash("hash_shr_1")?.id).toBe("shr_1");
  expect(desk.shares.findTaskShareLinkByHash("hash_missing")).toBeNull();
  expect(desk.shares.getTaskShareLink("shr_3")?.task_id).toBe("tsk_other");

  expect(desk.shares.revokeTaskShareLink("shr_1", "tsk_share", "2026-01-03T00:00:00.000Z")).toBe(true);
  expect(desk.shares.revokeTaskShareLink("shr_1", "tsk_share", "2026-01-04T00:00:00.000Z")).toBe(false);
  expect(desk.shares.revokeTaskShareLink("shr_2", "tsk_other", "2026-01-03T00:00:00.000Z")).toBe(false);
  expect(desk.shares.getTaskShareLink("shr_1")?.revoked_at).toBe("2026-01-03T00:00:00.000Z");

  desk.shares.deleteAllTaskShareLinks();
  expect(desk.shares.listTaskShareLinks("tsk_share")).toEqual([]);
  expect(desk.shares.listTaskShareLinks("tsk_other")).toEqual([]);
});

it("supersedes, claims, and patches setup proposals under a revision check", () => {
  const desk = newDesk();
  storeTask(desk, "tsk_setup");
  desk.setupProposals.insertSetupProposal(proposal({ id: "spp_1", revision: 1, status: "superseded" }));
  desk.setupProposals.insertSetupProposal(proposal({ id: "spp_2", revision: 2 }));
  expect(desk.setupProposals.latestSetupProposal("tsk_setup")?.id).toBe("spp_2");
  expect(desk.setupProposals.getSetupProposal("spp_1")?.revision).toBe(1);

  desk.setupProposals.supersedeOpenSetupProposals("tsk_setup", "2026-01-02T00:00:00.000Z");
  expect(desk.setupProposals.getSetupProposal("spp_2")).toMatchObject({ status: "superseded", updated_at: "2026-01-02T00:00:00.000Z" });

  desk.setupProposals.insertSetupProposal(proposal({ id: "spp_3", revision: 3 }));
  expect(desk.setupProposals.claimSetupProposal({
    id: "spp_3",
    taskId: "tsk_setup",
    revision: 2,
    fromStatus: "pending_confirmation",
    status: "applying",
    resultsJson: "{}",
    updatedAt: now,
  })).toBe(false);
  expect(desk.setupProposals.claimSetupProposal({
    id: "spp_3",
    taskId: "tsk_setup",
    revision: 3,
    fromStatus: "pending_confirmation",
    status: "applying",
    selectionJson: "{}",
    resultsJson: "{}",
    updatedAt: now,
  })).toBe(true);
  expect(desk.setupProposals.getSetupProposal("spp_3")).toMatchObject({ status: "applying", selection_json: "{}" });

  desk.setupProposals.updateSetupProposal("spp_3", { status: "applied", applied_by_name: "阿婵", updated_at: "2026-01-03T00:00:00.000Z" });
  expect(desk.setupProposals.getSetupProposal("spp_3")).toMatchObject({
    status: "applied",
    applied_by_name: "阿婵",
    results_json: "{}",
    updated_at: "2026-01-03T00:00:00.000Z",
  });
  desk.setupProposals.updateSetupProposal("spp_missing", { status: "applied" });
  expect(desk.setupProposals.getSetupProposal("spp_missing")).toBeNull();
});

it("imports schedule runs once per connection, schedule, and run", () => {
  const desk = newDesk();
  storeTask(desk, "tsk_run");
  expect(desk.scheduleImports.getScheduleRunImport("con_1", "sch_1", "run_1")).toBeNull();

  desk.scheduleImports.insertScheduleRunImport({
    connection_id: "con_1",
    schedule_id: "sch_1",
    run_id: "run_1",
    task_id: "tsk_run",
    created_at: now,
  });
  expect(desk.scheduleImports.getScheduleRunImport("con_1", "sch_1", "run_1")).toMatchObject({
    task_id: "tsk_run",
    project_id: DEFAULT_PROJECT_ID,
    title: "tsk_run",
    status: "backlog",
    workflow_state: "idle",
  });
  expect(desk.scheduleImports.listScheduleRunImports("con_1", "sch_1").map((row) => row.run_id)).toEqual(["run_1"]);
  expect(desk.scheduleImports.getScheduleRunImport("con_2", "sch_1", "run_1")).toBeNull();
});

it("records admin audits and lists template audits newest first", () => {
  const desk = newDesk();
  const actor = { actorType: "human", actorName: "阿婵", actorTokenId: null, entry: "human_rest" } as const;
  const first = desk.audit.insert("workflow_template.created", { id: "tpl_1", name: "流程" }, actor, { origin: "human_rest", diff: 1 }, "2026-01-01T00:00:00.000Z");
  desk.audit.insert("workflow_template.updated", { id: "tpl_1", name: "流程" }, actor, { origin: "human_rest", diff: 2 }, "2026-01-02T00:00:00.000Z");
  desk.audit.insert("workflow_template.deleted", { id: "tpl_2", name: "别的流程" }, actor, { origin: "human_rest", diff: 3 }, "2026-01-03T00:00:00.000Z");
  desk.audit.insert("task.deleted", { id: "tpl_1", name: "流程" }, actor, { origin: "human_rest" }, "2026-01-04T00:00:00.000Z");

  const rows = desk.audit.listTemplateAuditRows("tpl_1", 10);
  expect(rows.map((row) => row.action)).toEqual(["workflow_template.updated", "workflow_template.created"]);
  expect(rows.some((row) => row.id === first)).toBe(true);
  expect(desk.audit.listTemplateAuditRows("tpl_1", 1).map((row) => row.action)).toEqual(["workflow_template.updated"]);
  expect(desk.audit.listTemplateAuditRows("tpl_1", 10)[1].affected_json).toBe(JSON.stringify({ origin: "human_rest", diff: 1 }));
});