import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { setImmediate } from "node:timers/promises";
import Database from "better-sqlite3";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createTemplate, updateTemplate } from "../server/api/agent/admin.js";
import { reconcileInboxNotificationTasks } from "../server/domain/inbox-reconcile.js";
import type { SessionWatchPaseoPort, WorkspaceTitleSyncPaseoPort } from "../server/domain/ports/paseo.js";
import { assertResourceMigrationReady } from "../server/domain/resource-pools/context.js";
import { deliverSingleItem, reconcileHeadsForTask } from "../server/domain/session-watch-delivery.js";
import { buildTaskProgressSnapshot } from "../server/domain/session-watch-messages.js";
import { buildTaskRow, type TaskRowInput } from "../server/domain/tasks/factory.js";
import { migrateTemplateTasks } from "../server/domain/template-batch-migration.js";
import { previewTaskTemplateMigration } from "../server/domain/template-migration.js";
import { applyWorkflowPatch } from "../server/domain/workflow-patch.js";
import { WorkspaceTitleSync } from "../server/domain/workspace-title-sync.js";
import { FolioStore } from "../server/store/index.js";
import { RESOURCE_MIGRATION_SETTING_KEY } from "../server/store/settings.js";
import { DEFAULT_PROJECT_ID } from "../shared/default-project.js";
import { sampleAgent } from "./helpers.js";

const CREATED = "2026-12-25T01:00:00.000Z";
const BEFORE_END = "2026-12-25T02:00:00.000Z";
const END = "2026-12-25T03:00:00.000Z";
const NOW = "2026-12-25T04:00:00.000Z";
const ACTOR = { kind: "human", name: "Reviewer" } as const;
const BASE_URL = "http://localhost";
const stores: FolioStore[] = [];
const dirs: string[] = [];

afterEach(() => {
  vi.restoreAllMocks();
  for (const store of stores.splice(0)) store.close();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function openStore(file = ":memory:"): FolioStore {
  const store = new FolioStore(file);
  stores.push(store);
  store.tasks.ensureDefaultProject();
  return store;
}

function openWalStore() {
  const dir = mkdtempSync(path.join(tmpdir(), "folio-store-domain-"));
  dirs.push(dir);
  const file = path.join(dir, "desk.sqlite");
  return { file, store: openStore(file) };
}

function taskRow(id: string, patch: Partial<TaskRowInput> = {}) {
  return buildTaskRow({
    id, title: id, project_id: DEFAULT_PROJECT_ID, owner_name: "", reviewer_name: "",
    created_at: CREATED, updated_at: CREATED, ...patch,
  });
}

function seedTask(store: FolioStore, id: string, patch?: Partial<TaskRowInput>) {
  const task = taskRow(id, patch);
  store.tasks.insertTask(task);
  return task;
}

function boundTask(store: FolioStore) {
  const template = createTemplate(store, {
    name: "Review workflow", maxRejects: 3,
    stages: [{ name: "Review", kind: "human_only", position: 0, promptTemplate: "Original" }],
  });
  const task = taskRow("tsk_bound", { template_id: template.id });
  store.workflow.insertTaskWithTemplate(task, template.id);
  const [stage] = store.workflow.listTaskStages(task.id);
  if (!stage) throw new Error("missing bound stage fixture");
  return { task, template, stage };
}

function seedWaitingSlot(store: FolioStore) {
  store.db.prepare("DELETE FROM settings WHERE key = ?").run(RESOURCE_MIGRATION_SETTING_KEY);
  return seedTask(store, "tsk_waiting", { status: "in_progress", workflow_state: "waiting_slot" });
}

function appendEvent(store: FolioStore, taskId: string, type: string, at = CREATED, payload?: Record<string, unknown>) {
  return store.workflow.appendTaskEvent({ type, taskId, projectId: DEFAULT_PROJECT_ID, at, payload }).seq;
}

function watchFixture(store: FolioStore, taskId: string, activatedAfterSeq = 0) {
  const target = { connection_id: "con_watch", endpoint_generation: 1, server_id: "srv_watch", paseo_agent_id: "agt_watch" };
  store.connections.insertConnection({
    id: target.connection_id, name: "Watch host", url: "ws://localhost:1", transport: "direct",
    relay_security: null, watch_enabled: 0, inject_folio_mcp: 0, system_prompt: "",
    server_id: target.server_id, endpoint_generation: 1, created_at: CREATED, updated_at: CREATED,
  });
  const tokenId = "tok_fixture";
  store.auth.insertToken({
    id: tokenId, name: "Watch only", token_hash: "fixture-hash", token_prefix: "desk_fixture", scope: "scoped",
    can_approve_human_stages: 0, permissions_json: '["session_watches:write"]', expires_at: null, created_at: CREATED, revoked_at: null,
  });
  const head = store.sessionWatches.ensureHead({ id: "swh_fixture", serverId: target.server_id,
    paseoAgentId: target.paseo_agent_id, taskId, cursorSeq: activatedAfterSeq, nowIso: CREATED });
  const sourceId = "sws_fixture";
  store.sessionWatches.insertSource({
    ...target, id: sourceId, head_id: head.id, token_id: tokenId, source_kind: "manual", origin_kind: "manual",
    task_id: taskId, status: "active", source_generation: 1, cursor_seq: activatedAfterSeq, activated_after_seq: activatedAfterSeq,
    expires_at: null, handoff_id: null, legacy_record_key: null,
    created_at: CREATED, updated_at: CREATED, ended_at: null,
  });
  const bridge = {
    isLive: () => true,
    liveServerId: () => target.server_id,
    knownSecrets: () => [],
    inspectLive: vi.fn<SessionWatchPaseoPort["inspectLive"]>().mockResolvedValue(sampleAgent({ id: target.paseo_agent_id })),
    inspectMessageDelivery: vi.fn<SessionWatchPaseoPort["inspectMessageDelivery"]>().mockResolvedValue({ status: "confirmed", matchedLegacy: true }),
    send: vi.fn<SessionWatchPaseoPort["send"]>(),
    cachedAgent: () => null,
    track: vi.fn(),
    onWorkflowConnectionState: () => () => {},
  } satisfies SessionWatchPaseoPort;
  const deps = { store, bridge, baseUrl: BASE_URL, retryDelaysMs: [1000], clock: () => new Date(NOW), isClosing: () => false };
  return { deps, bridge, tokenId, headId: head.id,
    deliveries: () => store.sessionWatches.listDeliveriesForHead(head.id) };
}

describe("template preview SQLite visibility", () => {
  it("sees an uncommitted template update and migrates with one post-commit fanout", () => {
    const { store, file } = openWalStore();
    const { task, template } = boundTask(store);
    const changes = vi.fn();
    const peer = new Database(file, { readonly: true, timeout: 0 });
    try {
      const committedTemplate = peer.prepare("SELECT max_rejects FROM workflow_templates WHERE id = ?").pluck();
      const committedTask = peer.prepare("SELECT max_rejects FROM tasks WHERE id = ?").pluck();
      store.onTaskChange((ids) => changes(ids, committedTask.get(task.id)));
      expect(previewTaskTemplateMigration(store, task.id)).toMatchObject({ canMigrate: false, planToken: null });
      store.transaction(() => {
        updateTemplate(store, template.id, { version: template.version, maxRejects: 9 });
        expect(committedTemplate.get(template.id)).toBe(3);
        expect(previewTaskTemplateMigration(store, task.id)).toMatchObject({
          canMigrate: true, planToken: expect.any(String), policyDiff: { maxRejects: { before: 3, after: 9 } },
        });
        expect(store.tasks.getTask(task.id)?.max_rejects).toBe(3);
        const report = migrateTemplateTasks(store, template.id, ACTOR);
        expect(report.results.map(({ taskId, outcome }) => [taskId, outcome])).toEqual([[task.id, "migrated"]]);
        expect(store.tasks.getTask(task.id)?.max_rejects).toBe(9);
        expect(changes).not.toHaveBeenCalled();
      });
      expect(committedTemplate.get(template.id)).toBe(9);
      expect(store.tasks.getTask(task.id)?.max_rejects).toBe(9);
      expect(changes).toHaveBeenCalledExactlyOnceWith([task.id], 9);
    } finally {
      peer.close();
    }
  });

  it("keeps a consistent deferred WAL snapshot while a second connection reads and commits", () => {
    const { store, file } = openWalStore();
    const { task, template } = boundTask(store);
    const peer = new Database(file, { timeout: 0 });
    try {
      const readTask = store.tasks.getTask.bind(store.tasks);
      vi.spyOn(store.tasks, "getTask").mockImplementationOnce((id) => {
        const snapshot = readTask(id);
        // The first real SELECT pins the preview snapshot. Interleave a separate
        // connection before preview reads the template, without timers or retries.
        const readTemplate = peer.prepare("SELECT max_rejects FROM workflow_templates WHERE id = ?").pluck();
        expect(readTemplate.get(template.id)).toBe(3);
        peer.prepare("UPDATE workflow_templates SET max_rejects = 9, version = version + 1 WHERE id = ?").run(template.id);
        expect(readTemplate.get(template.id)).toBe(9);
        return snapshot;
      });
      expect(previewTaskTemplateMigration(store, task.id)).toMatchObject({
        canMigrate: false, planToken: null, policyDiff: { maxRejects: { before: 3, after: 3 } },
      });
      expect(previewTaskTemplateMigration(store, task.id)).toMatchObject({
        canMigrate: true, policyDiff: { maxRejects: { before: 3, after: 9 } },
      });
    } finally {
      peer.close();
    }
  });
});

describe("resource migration startup boundary", () => {
  it("backfills only unsequenced slot waiters and never repeats after the marker", () => {
    const store = openStore();
    const waiting = seedWaitingSlot(store);
    const queuedBacklog = seedTask(store, "tsk_backlog", { status: "backlog", workflow_state: "waiting_slot" });
    store.tasks.updateTask(queuedBacklog.id, { slot_continuation: 1, updated_at: NOW });
    const sequenced = seedTask(store, "tsk_sequenced", { status: "in_progress", workflow_state: "waiting_slot" });
    const idle = seedTask(store, "tsk_idle");
    store.tasks.updateTask(sequenced.id, { slot_wait_seq: 8, updated_at: NOW });

    assertResourceMigrationReady(store);
    const marker = store.settings.getSetting(RESOURCE_MIGRATION_SETTING_KEY);
    expect(JSON.parse(marker ?? "null")).toMatchObject({ version: 1, mode: "auto_empty", completedAt: expect.any(String) });
    expect([waiting, sequenced, idle].map(({ id }) => store.tasks.getTask(id)?.slot_wait_seq)).toEqual([1, 8, null]);
    expect(store.tasks.getTask(queuedBacklog.id)).toMatchObject({ slot_wait_seq: 1, slot_continuation: 1 });

    const later = seedTask(store, "tsk_later", { workflow_state: "waiting_slot" });
    assertResourceMigrationReady(store);
    expect(store.settings.getSetting(RESOURCE_MIGRATION_SETTING_KEY)).toBe(marker);
    expect(store.tasks.getTask(later.id)?.slot_wait_seq).toBeNull();
  });

  it("rolls back the slot backfill if writing the migration marker fails", () => {
    const store = openStore();
    const waiting = seedWaitingSlot(store);
    store.db.exec(`CREATE TEMP TRIGGER fail_migration_marker BEFORE INSERT ON settings
      WHEN NEW.key = '${RESOURCE_MIGRATION_SETTING_KEY}'
      BEGIN SELECT RAISE(ABORT, 'marker write aborted'); END`);
    expect(() => assertResourceMigrationReady(store)).toThrow("marker write aborted");
    expect(store.tasks.getTask(waiting.id)?.slot_wait_seq).toBeNull();
    expect(store.settings.getSetting(RESOURCE_MIGRATION_SETTING_KEY)).toBeNull();
  });

  it("fails closed on existing legacy concurrency without backfill or marker", () => {
    const store = openStore();
    const waiting = seedWaitingSlot(store);
    store.db.prepare("UPDATE projects SET max_concurrency = 2 WHERE id = ?").run(DEFAULT_PROJECT_ID);
    expect(() => assertResourceMigrationReady(store)).toThrow(expect.objectContaining({ status: 409, code: "resource_migration_required" }));
    expect(store.tasks.getTask(waiting.id)?.slot_wait_seq).toBeNull();
    expect(store.settings.getSetting(RESOURCE_MIGRATION_SETTING_KEY)).toBeNull();
  });

  it.each(["marker", "legacy restriction"] as const)("rechecks a %s committed by a peer after the fast check", (change) => {
    const { store, file } = openWalStore();
    const waiting = seedWaitingSlot(store);
    const peer = new Database(file, { timeout: 0 });
    const peerMarker = JSON.stringify({ version: 1, mode: "auto_empty", completedAt: BEFORE_END });
    try {
      const hasLegacy = store.resources.hasLegacyConcurrencyData.bind(store.resources);
      vi.spyOn(store.resources, "hasLegacyConcurrencyData").mockImplementationOnce(() => {
        const result = hasLegacy();
        if (change === "marker") {
          peer.prepare("INSERT INTO settings(key, value) VALUES (?, ?)").run(RESOURCE_MIGRATION_SETTING_KEY, peerMarker);
        } else {
          peer.prepare("UPDATE projects SET max_concurrency = 2 WHERE id = ?").run(DEFAULT_PROJECT_ID);
        }
        return result;
      });
      if (change === "marker") assertResourceMigrationReady(store);
      else expect(() => assertResourceMigrationReady(store)).toThrow(expect.objectContaining({ status: 409, code: "resource_migration_required" }));
      expect(store.tasks.getTask(waiting.id)?.slot_wait_seq).toBeNull();
      expect(store.settings.getSetting(RESOURCE_MIGRATION_SETTING_KEY)).toBe(change === "marker" ? peerMarker : null);
    } finally {
      peer.close();
    }
  });
});

describe("session watch SQLite query behavior", () => {
  it.each([
    [199, "completed"], [200, "completed"], [199, "closed"], [200, "closed"],
  ] as const)("resolves the first canonical event after %i old events and reopening (%s)", (oldCount, kind) => {
    const store = openStore();
    const task = seedTask(store, "tsk_watched", kind === "completed"
      ? { status: "done", workflow_state: "completed", completed_at: END }
      : { status: "closed", workflow_state: "closed", closed_at: END });
    const other = seedTask(store, "tsk_other");
    const { deps, headId, deliveries } = watchFixture(store, task.id);
    const type = kind === "completed" ? "workflow.completed" : "task.closed";
    const { canonical, last } = store.transaction(() => {
      for (let index = 0; index < oldCount; index += 1) appendEvent(store, task.id, type, END);
      if (kind === "completed") {
        appendEvent(store, task.id, "task.status_changed", END, { from: "done", to: "idle" });
      } else {
        appendEvent(store, task.id, "stage.rejected", END);
      }
      appendEvent(store, other.id, type, END);
      appendEvent(store, task.id, "stage.delivered", END);
      const canonical = kind === "completed"
        ? appendEvent(store, task.id, "task.status_changed", CREATED, { from: "awaiting_review", to: "done" })
        : appendEvent(store, task.id, type, CREATED);
      appendEvent(store, task.id, type, NOW);
      return { canonical, last: appendEvent(store, other.id, type, NOW) };
    });
    expect(reconcileHeadsForTask(deps, task.id)).toBeGreaterThan(0);
    expect(deliveries()).toEqual([expect.objectContaining({ event_seq: canonical, kind, delivery_state: "queued" })]);
    expect(store.sessionWatches.getHead(headId)?.cursor_seq).toBe(last);
    expect(reconcileHeadsForTask(deps, task.id)).toBe(0);
  });

  it("never queues a terminal event from before or exactly at source activation", () => {
    const store = openStore();
    const task = seedTask(store, "tsk_done", { status: "done", workflow_state: "completed", completed_at: END });
    const seen = appendEvent(store, task.id, "workflow.completed");
    const { deps, deliveries } = watchFixture(store, task.id, seen);
    appendEvent(store, task.id, "workflow.completed");
    reconcileHeadsForTask(deps, task.id);
    expect(deliveries()).toEqual([]);
  });

  it("defers a blocked queued delivery and re-arms the same key when the round is unblocked", async () => {
    const store = openStore();
    const task = seedTask(store, "tsk_done", { status: "done", workflow_state: "completed", completed_at: END });
    const { deps, bridge, headId, deliveries } = watchFixture(store, task.id);
    const seq = appendEvent(store, task.id, "workflow.completed");
    reconcileHeadsForTask(deps, task.id);
    const [delivery] = deliveries();
    store.sessionWatches.setHeadBlockedRound({ id: headId, kind: "completed", key: "terminal|completed", eventSeq: seq, updatedAt: NOW });
    await deliverSingleItem(deps, delivery!.id);
    expect(deliveries()).toEqual([expect.objectContaining({
      id: delivery!.id, delivery_state: "queued", attempts: 0, claim_nonce: null, has_unknown_attempt: 0,
      next_attempt_at: "2026-12-25T04:01:00.000Z", last_error: "blocked_round",
    })]);
    expect(bridge.inspectLive).not.toHaveBeenCalled();
    expect(bridge.send).not.toHaveBeenCalled();

    store.sessionWatches.setHeadBlockedRound({ id: headId, kind: null, key: null, eventSeq: null, updatedAt: NOW });
    reconcileHeadsForTask(deps, task.id);
    expect(deliveries()).toEqual([expect.objectContaining({ id: delivery!.id, next_attempt_at: NOW, last_error: null })]);
    await deliverSingleItem(deps, delivery!.id);
    expect(bridge.send).toHaveBeenCalledExactlyOnceWith("con_watch", "agt_watch", delivery!.message_text,
      { messageId: delivery!.message_id, activeTurnBehavior: "queue" }, 1);
    expect(deliveries()).toEqual([expect.objectContaining({ id: delivery!.id, delivery_state: "confirmed", attempts: 1 })]);
  });

  it("uses the recorded host anchor and message key for a read-only terminal recheck", async () => {
    const store = openStore();
    const task = seedTask(store, "tsk_done", { status: "done", workflow_state: "completed", completed_at: END });
    const { deps, bridge, headId, deliveries } = watchFixture(store, task.id);
    const seq = appendEvent(store, task.id, "workflow.completed", END);
    reconcileHeadsForTask(deps, task.id);
    const [delivery] = deliveries();
    const anchor = { timelineEpoch: "a", tailSeq: 40 };
    expect(store.sessionWatches.claimDeliveryForSending({ id: delivery!.id, claimNonce: "test-attempt", hostAnchorJson: JSON.stringify(anchor), nowIso: NOW })).toBe(true);
    store.sessionWatches.recoverInterruptedSending(NOW);
    await deliverSingleItem(deps, delivery!.id);
    expect(bridge.inspectMessageDelivery).toHaveBeenCalledExactlyOnceWith(
      "con_watch", "agt_watch", { messageId: delivery!.message_id, canonicalPayloadHash: delivery!.canonical_payload_hash, hostAnchor: anchor }, 1,
    );
    expect(bridge.send).not.toHaveBeenCalled();
    expect(store.sessionWatches.getHead(headId)).toMatchObject({ last_covered_terminal_seq: seq, last_covered_terminal_kind: "completed" });
    expect(deliveries()).toEqual([expect.objectContaining({ delivery_state: "confirmed" })]);
  });

  it("does not look up delivery history or send a queued item after client token revocation", async () => {
    const store = openStore();
    const task = seedTask(store, "tsk_done", { status: "done", workflow_state: "completed" });
    const { deps, bridge, tokenId, deliveries } = watchFixture(store, task.id);
    appendEvent(store, task.id, "workflow.completed");
    reconcileHeadsForTask(deps, task.id);
    const [delivery] = deliveries();
    store.auth.revokeToken(tokenId, NOW);
    await deliverSingleItem(deps, delivery!.id);
    expect(deliveries()).toEqual([expect.objectContaining({ delivery_state: "abandoned", last_error: "no_live_source" })]);
    expect(bridge.inspectLive).not.toHaveBeenCalled();
    expect(bridge.inspectMessageDelivery).not.toHaveBeenCalled();
    expect(bridge.send).not.toHaveBeenCalled();
  });

  it("prefers a delivered run summary, then the latest delivered event by sequence", () => {
    const store = openStore();
    const { task, stage } = boundTask(store);
    store.tasks.updateTask(task.id, { status: "done", workflow_state: "completed", completed_at: END, updated_at: END });
    const done = store.tasks.getTask(task.id)!;
    expect(buildTaskProgressSnapshot(store, done, BASE_URL).progress.summary).toBe("任务已完成。");
    appendEvent(store, task.id, "stage.delivered", END, { summary: "Older sequence" });
    appendEvent(store, task.id, "stage.delivered", BEFORE_END, { summary: "  Latest delivered  " });
    appendEvent(store, task.id, "workflow.completed", END, { summary: "Not a delivery" });
    appendEvent(store, seedTask(store, "tsk_other").id, "stage.delivered", END, { summary: "Other task" });
    expect(buildTaskProgressSnapshot(store, done, BASE_URL).progress.summary).toBe("任务已完成：Latest delivered");

    store.db.prepare(`INSERT INTO stage_runs
      (id, task_id, task_stage_id, attempt, kind, status, delivery_summary, started_at, updated_at)
      VALUES ('run_delivered', ?, ?, 1, 'human_only', 'delivered', '  Stored run summary  ', ?, ?)`)
      .run(task.id, stage.id, CREATED, END);
    expect(buildTaskProgressSnapshot(store, done, BASE_URL).progress.summary).toBe("任务已完成：Stored run summary");
    store.runs.updateStageRun("run_delivered", { delivery_summary: "   ", updated_at: NOW });
    expect(buildTaskProgressSnapshot(store, done, BASE_URL).progress.summary).toBe("任务已完成：Latest delivered");
  });

  it.each(["{oops", "null", "[1]", "   ", '{"summary":"   "}'])("does not fall back to an older delivery for payload %j", (payload) => {
    const store = openStore();
    const task = seedTask(store, "tsk_done", { status: "done", workflow_state: "completed" });
    appendEvent(store, task.id, "stage.delivered", BEFORE_END, { summary: "Previous delivery" });
    const latest = appendEvent(store, task.id, "stage.delivered", END);
    store.db.prepare("UPDATE task_events SET payload_json = ? WHERE seq = ?").run(payload, latest);

    expect(buildTaskProgressSnapshot(store, task, BASE_URL).progress.summary).toBe("任务已完成。");
  });
});

describe("ambient SQLite transaction and connection state", () => {
  it.each(["raw SQLite", "Folio"] as const)("rolls back inbox and patch writes without early fanout in a %s transaction", (kind) => {
    const store = openStore();
    const inboxTask = seedTask(store, "tsk_review", { status: "awaiting_review" });
    const { task, stage } = boundTask(store);
    const changes = vi.fn();
    const commits = vi.fn();
    store.onTaskChange(changes);
    store.onCommit(commits);
    const events = () => store.workflow.listTaskEvents({ taskId: inboxTask.id, afterSeq: 0, limit: 10 }).events;
    const beforeActivity = store.collaboration.listActivity(task.id);
    const abort = new Error("rollback the outer transaction");
    const write = () => {
      reconcileInboxNotificationTasks(store, [inboxTask.id], { now: NOW });
      expect(store.outboundWebhooks.getInboxState(inboxTask.id)).toMatchObject({ reason: "awaiting_review" });
      expect(events()).toMatchObject([{ type: "inbox.entered", taskId: inboxTask.id, at: NOW }]);

      const result = applyWorkflowPatch(store, task.id, [
        { op: "update_stage", stageId: stage.id, fields: { prompt_template: "Updated" } },
        { op: "update_policy", max_rejects: 9 },
      ], ACTOR);
      expect(result).toMatchObject({ changed: true, task: { max_rejects: 9 }, stages: [{ prompt_template: "Updated" }] });
      expect(store.collaboration.listActivity(task.id)).toEqual(expect.arrayContaining([expect.objectContaining({ kind: "workflow_migrated" })]));
      expect(changes).not.toHaveBeenCalled();
      expect(commits).not.toHaveBeenCalled();
      throw abort;
    };

    expect(() => kind === "raw SQLite" ? store.db.transaction(write)() : store.transaction(write)).toThrow(abort);
    expect(store.outboundWebhooks.getInboxState(inboxTask.id)).toBeNull();
    expect(events()).toEqual([]);
    expect(store.tasks.getTask(task.id)?.max_rejects).toBe(3);
    expect(store.workflow.getTaskStage(stage.id)?.prompt_template).toBe("Original");
    expect(store.collaboration.listActivity(task.id)).toEqual(beforeActivity);
    expect(changes).not.toHaveBeenCalled();
    expect(commits).not.toHaveBeenCalled();
  });

  it("ignores a queued workspace title scan after its SQLite connection closes", async () => {
    const store = openStore();
    const bridge = {
      isLive: () => true, knownSecrets: () => [], cachedAgents: () => [], track: vi.fn(),
      onWorkflowConnectionState: () => () => {}, onAgentsUpdate: () => () => {},
      workflowConnectionState: vi.fn<WorkspaceTitleSyncPaseoPort["workflowConnectionState"]>(),
      inspectWorkspaceTitle: vi.fn<WorkspaceTitleSyncPaseoPort["inspectWorkspaceTitle"]>(),
      setWorkspaceTitle: vi.fn<WorkspaceTitleSyncPaseoPort["setWorkspaceTitle"]>(),
    } satisfies WorkspaceTitleSyncPaseoPort;
    const sync = new WorkspaceTitleSync(store, bridge);
    try {
      sync.reconcileAll();
      store.close();
      await sync.flush();
      expect(bridge.inspectWorkspaceTitle).not.toHaveBeenCalled();
      expect(bridge.setWorkspaceTitle).not.toHaveBeenCalled();
    } finally {
      await sync.close();
    }
  });
});

describe("controlled SQLite capabilities", () => {
  const key = "boundary.preview";
  const abort = new Error("abort preview");
  const readOnly = expect.objectContaining({ code: "SQLITE_READONLY" });

  it("rejects same-connection writes and leaves the connection writable afterward", () => {
    const store = openStore();
    expect(() => store.readTransaction(() => store.settings.setSetting(key, "forbidden"))).toThrow(readOnly);
    expect(store.settings.getSetting(key)).toBeNull();
    store.settings.setSetting(key, "allowed");
    expect(store.settings.getSetting(key)).toBe("allowed");
  });

  it.each([0, 1])("restores query_only=%i across successful and failing nested previews", (queryOnly) => {
    const store = openStore();
    const write = () => store.settings.setSetting(key, "forbidden");
    store.db.pragma(`query_only = ${queryOnly}`);
    store.readTransaction(() => {
      expect(store.readTransaction(() => store.settings.getSetting(key))).toBeNull();
      expect(write).toThrow(readOnly);
      expect(() => store.readTransaction(write)).toThrow(readOnly);
      expect(write).toThrow(readOnly);
    });
    if (queryOnly) expect(write).toThrow(readOnly);
    else write();
    expect(store.db.pragma("query_only", { simple: true })).toBe(queryOnly);
  });

  it("rejects async callbacks before invocation, including work after an await", async () => {
    const store = openStore();
    let executed = false;
    const callback = async () => {
      executed = true;
      await Promise.resolve();
      store.settings.setSetting(key, "forbidden");
    };
    // @ts-expect-error Runtime guard also covers callers outside the type system.
    expect(() => store.readTransaction(callback)).toThrow(/callback must be synchronous/);
    await Promise.resolve();
    expect(executed).toBe(false);
    expect(store.settings.getSetting(key)).toBeNull();
  });

  it.each([
    ["resolving Promise", () => Promise.resolve("result")],
    ["rejecting Promise", () => Promise.reject(abort)],
    ["custom thenable", () => ({ then: vi.fn<PromiseLike<never>["then"]>() })],
  ] as const)("rejects a synchronous callback returning a %s without leaving the transaction open", async (_name, callback) => {
    const store = openStore();
    const unhandled = vi.fn();
    const onRejection = (reason: unknown) => { if (reason === abort) unhandled(reason); };
    process.on("unhandledRejection", onRejection);
    try {
      // @ts-expect-error PromiseLike results are disallowed in addition to native async callbacks.
      expect(() => store.readTransaction(callback)).toThrow(/callback must be synchronous/);
      await setImmediate();
      expect(unhandled).not.toHaveBeenCalled();
      expect(store.inTransaction()).toBe(false);
      store.settings.setSetting(key, "allowed");
      expect(store.settings.getSetting(key)).toBe("allowed");
    } finally {
      process.off("unhandledRejection", onRejection);
    }
  });

  it.each(["commit", "rollback"] as const)("restores writes after nested previews and waits for outer %s to fan out", (outcome) => {
    const store = openStore();
    const task = seedTask(store, "tsk_preview_parent");
    const commits = vi.fn();
    store.onCommit(commits);
    const run = () => store.transaction(() => {
      store.settings.setSetting(key, "uncommitted");
      expect(store.readTransaction(() => store.settings.getSetting(key))).toBe("uncommitted");
      appendEvent(store, task.id, "task.updated");
      expect(() => store.readTransaction(() => store.settings.setSetting(key, "forbidden"))).toThrow(readOnly);
      store.settings.setSetting(key, outcome);
      appendEvent(store, task.id, "task.updated");
      expect(commits).not.toHaveBeenCalled();
      if (outcome === "rollback") throw abort;
    });
    if (outcome === "rollback") {
      expect(run).toThrow(abort);
      expect(store.settings.getSetting(key)).toBeNull();
      expect(commits).not.toHaveBeenCalled();
    } else {
      run();
      expect(store.settings.getSetting(key)).toBe("commit");
      expect(commits).toHaveBeenCalledExactlyOnceWith({ events: [
        expect.objectContaining({ taskId: task.id, type: "task.updated" }),
        expect.objectContaining({ taskId: task.id, type: "task.updated" }),
      ], readyTaskIds: [] });
    }
  });

  it("reads actual open and transaction state, including SQLite transactions without Folio write frames", () => {
    const store = openStore();
    expect(store.isOpen()).toBe(true);
    expect(store.inTransaction()).toBe(false);
    expect(store.readTransaction(() => store.inTransaction())).toBe(true);
    expect(store.inTransaction()).toBe(false);
    expect(store.db.transaction(() => store.inTransaction())()).toBe(true);
    expect(store.inTransaction()).toBe(false);
    store.close();
    expect(store.isOpen()).toBe(false);
  });

  it("only backfills wait sequences within a caller-owned transaction", () => {
    const store = openStore();
    const waiting = seedWaitingSlot(store);
    expect(() => store.resources.backfillWaitingSlotWaitSeq()).toThrow(/requires an active transaction/);
    expect(store.tasks.getTask(waiting.id)?.slot_wait_seq).toBeNull();
    expect(store.db.transaction(() => store.resources.backfillWaitingSlotWaitSeq())()).toBeUndefined();
    expect(store.tasks.getTask(waiting.id)?.slot_wait_seq).toBe(1);
  });

  it("reconciles across malformed event payload pages without decoding those payloads", () => {
    const store = openStore();
    const task = seedTask(store, "tsk_payload_pages", { status: "done", workflow_state: "completed" });
    const { deps, deliveries } = watchFixture(store, task.id);
    const malformed = "{ malformed watch payload";
    const corrupt = store.db.prepare("UPDATE task_events SET payload_json = ? WHERE seq = ?");
    const terminalSeq = store.transaction(() => {
      for (let index = 0; index < 201; index += 1) {
        const seq = appendEvent(store, task.id, "workflow.started");
        corrupt.run(malformed, seq);
      }
      const seq = appendEvent(store, task.id, "workflow.completed");
      corrupt.run(malformed, seq);
      return seq;
    });
    const parse = vi.spyOn(JSON, "parse");
    expect(store.workflow.listTaskEventRoundCandidates("", ["workflow.completed"], 0, 200)).toEqual([]);
    reconcileHeadsForTask(deps, task.id);
    expect(deliveries()).toEqual([expect.objectContaining({ event_seq: terminalSeq, kind: "completed", delivery_state: "queued" })]);
    expect(parse.mock.calls.some(([text]) => text === malformed)).toBe(false);
  });
});
