import { afterEach, expect, it } from "vitest";
import { FolioStore } from "../server/store/index.js";
import {
  CollaborationStore,
  type ActivityRow,
  type ArtifactRow,
  type AttachmentRow,
  type CommentRow,
  type CommentTurnRunRef,
  type EvidenceInsertRow,
} from "../server/store/collaboration.js";

const open: FolioStore[] = [];

afterEach(() => {
  while (open.length) open.pop()?.close();
});

const removedMethods = [
  "listArtifacts",
  "insertArtifact",
  "listActivity",
  "hasActivity",
  "insertActivity",
  "humanBlockMarked",
  "noteHumanBlock",
  "listComments",
  "getComment",
  "getCommentBySubmission",
  "setCommentNotifications",
  "recordCommentTurnDispatch",
  "removeCommentTurnDispatch",
  "hasCommentTurnDispatch",
  "settleInterruptedCommentNotifications",
  "insertComment",
  "deleteComment",
  "updateTaskComment",
  "listAttachments",
  "countAttachments",
  "getAttachment",
  "insertAttachment",
  "deleteAttachment",
  "enqueuePendingAttachmentDeletes",
  "enqueuePendingAttachmentDelete",
  "listPendingAttachmentDeletes",
  "countPendingAttachmentDeletes",
  "deletePendingAttachmentDelete",
  "recordPendingAttachmentDeleteFailure",
] as const;

function deskWith(mode: "mounted" | "direct"): { desk: FolioStore; collaboration: CollaborationStore } {
  const desk = new FolioStore(":memory:");
  open.push(desk);
  return { desk, collaboration: mode === "mounted" ? desk.collaboration : new CollaborationStore(desk.db) };
}

function seedTask(desk: FolioStore, taskId = "tsk_1"): void {
  const now = "2026-01-01T00:00:00.000Z";
  desk.db.prepare("INSERT INTO projects(id, name, created_at, updated_at) VALUES ('prj_1', '项目', ?, ?)").run(now, now);
  desk.db.prepare(
    `INSERT INTO tasks(id, project_id, title, status, owner_type, owner_name, reviewer_name, created_at, updated_at)
     VALUES (?, 'prj_1', '任务', 'backlog', 'human', '人', '人', ?, ?)`,
  ).run(taskId, now, now);
}

function seedRun(desk: FolioStore, taskId: string, run: CommentTurnRunRef & { finished_at?: string | null; status?: string }): void {
  const now = "2026-01-01T00:00:00.000Z";
  desk.db.prepare(
    `INSERT INTO task_stages(id, task_id, position, name, kind, created_at, updated_at)
     VALUES ('stg_1', ?, 0, '阶段', 'agent', ?, ?)`,
  ).run(taskId, now, now);
  desk.db.prepare(
    `INSERT INTO stage_runs(
      id, task_id, task_stage_id, attempt, kind, status, connection_id, paseo_endpoint_generation, paseo_agent_id,
      started_at, finished_at, updated_at
    ) VALUES (?, ?, 'stg_1', 1, 'agent', ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    run.id,
    taskId,
    run.status ?? "running",
    run.connection_id,
    run.paseo_endpoint_generation,
    run.paseo_agent_id,
    now,
    run.finished_at ?? null,
    now,
  );
}

function comment(id: string, createdAt: string, extra: Partial<CommentRow> = {}): CommentRow {
  return {
    id,
    task_id: "tsk_1",
    stage_run_id: null,
    actor_type: "human",
    actor_name: "人",
    body: id,
    created_at: createdAt,
    ...extra,
  };
}

function activity(id: string, kind: string, createdAt: string): ActivityRow {
  return { id, task_id: "tsk_1", actor_type: "system", actor_name: "Folio", kind, body: id, created_at: createdAt };
}

function artifact(id: string, createdAt: string): ArtifactRow {
  return { id, task_id: "tsk_1", label: id, href: `https://example.test/${id}`, created_by: "人", created_at: createdAt };
}

function attachment(id: string, createdAt: string, storageKey: string): AttachmentRow {
  return {
    id,
    task_id: "tsk_1",
    stage_run_id: null,
    filename: `${id}.txt`,
    mime_type: "text/plain",
    size_bytes: 4,
    sha256: id,
    storage_backend: "local",
    storage_key: storageKey,
    uploaded_by_type: "human",
    uploaded_by_name: "人",
    created_at: createdAt,
  };
}

it("keeps comments, activity, artifacts, and attachments on CollaborationStore", () => {
  const mounted = deskWith("mounted");
  const direct = new CollaborationStore(mounted.desk.db);
  for (const name of removedMethods) expect(name in mounted.desk).toBe(false);
  seedTask(mounted.desk);
  const run: CommentTurnRunRef = { id: "run_1", connection_id: "con_1", paseo_endpoint_generation: 2, paseo_agent_id: "agt_1" };
  seedRun(mounted.desk, "tsk_1", run);

  const earlier = comment("cmt_1", "2026-01-01T00:00:00.000Z", { mentions_json: "[{\"stageId\":\"stg_1\"}]" });
  const later = comment("cmt_2", "2026-01-01T00:00:00.000Z", { notification_json: "[]" });
  direct.insertComment(earlier, "sub_1");
  mounted.collaboration.insertComment(later);
  expect(direct.listComments("tsk_1").map((row) => row.id)).toEqual(["cmt_1", "cmt_2"]);
  expect(mounted.collaboration.getComment("cmt_1")?.body).toBe("cmt_1");
  expect(direct.getComment("missing")).toBeNull();
  expect(mounted.collaboration.getCommentBySubmission("tsk_1", "sub_1")?.id).toBe("cmt_1");
  expect(direct.getCommentBySubmission("tsk_1", "missing")).toBeNull();

  direct.setCommentNotifications("cmt_2", [{ stageId: "stg_1", stageName: "阶段", stagePosition: 0, status: "sent" }]);
  expect(JSON.parse(mounted.collaboration.getComment("cmt_2")?.notification_json ?? "")).toEqual([
    { stageId: "stg_1", stageName: "阶段", stagePosition: 0, status: "sent" },
  ]);

  direct.recordCommentTurnDispatch(run, "comment:cmt_1");
  expect(mounted.collaboration.hasCommentTurnDispatch(run)).toBe(true);
  expect(direct.hasCommentTurnDispatch(run, "comment:cmt_1")).toBe(true);
  expect(direct.hasCommentTurnDispatch(run, "comment:other")).toBe(false);
  expect(direct.hasCommentTurnDispatch({ ...run, paseo_agent_id: "agt_other" })).toBe(false);
  mounted.collaboration.removeCommentTurnDispatch(run.id, "comment:cmt_1");
  expect(direct.hasCommentTurnDispatch(run)).toBe(false);

  expect("deleteComment" in direct).toBe(false);
  expect("updateTaskComment" in direct).toBe(false);
  const blockedPatch = {
    body: "不该写入",
    summary: "不该写入摘要",
    kind: "decision",
    scope: "stage",
    scope_stage_id: "stg_1",
    parent_comment_id: "cmt_2",
    target_item_id: "1",
  } as Partial<CommentRow>;
  const unchanged = direct.updateCommentSemantics("tsk_1", "cmt_1", blockedPatch);
  expect(unchanged).toMatchObject({
    body: "cmt_1",
    summary: null,
    kind: "note",
    scope: "task",
    scope_stage_id: null,
    parent_comment_id: null,
    target_item_id: null,
    mentions_json: "[{\"stageId\":\"stg_1\"}]",
  });
  const semanticUpdate = mounted.collaboration.updateCommentSemantics("tsk_1", "cmt_1", {
    status: "addressed",
    resolved_by: "人",
    resolved_at: "2026-01-03T00:00:00.000Z",
  });
  expect(semanticUpdate).toMatchObject({
    body: "cmt_1",
    status: "addressed",
    resolved_by: "人",
    resolved_at: "2026-01-03T00:00:00.000Z",
  });
  expect(direct.updateCommentSemantics("tsk_other", "cmt_1", { status: "open" })).toBeNull();
  expect(mounted.collaboration.listComments("tsk_1")).toHaveLength(2);

  direct.insertArtifact(artifact("art_old", "2026-01-01T00:00:00.000Z"));
  mounted.collaboration.insertArtifact(artifact("art_new", "2026-01-02T00:00:00.000Z"));
  expect(direct.listArtifacts("tsk_1").map((row) => row.id)).toEqual(["art_new", "art_old"]);

  direct.insertAttachment(attachment("att_1", "2026-01-01T00:00:00.000Z", "key-1"));
  mounted.collaboration.insertAttachment(attachment("att_2", "2026-01-02T00:00:00.000Z", "key-2"));
  expect(direct.listAttachments("tsk_1").map((row) => row.id)).toEqual(["att_1", "att_2"]);
  expect(mounted.collaboration.listAttachments("tsk_1", 1)).toHaveLength(1);
  expect(direct.countAttachments("tsk_1")).toBe(2);
  expect(mounted.collaboration.getAttachment("att_1")?.storage_key).toBe("key-1");
  expect(direct.getAttachment("missing")).toBeNull();
  direct.deleteAttachment("att_2");
  expect(mounted.collaboration.countAttachments("tsk_1")).toBe(1);

  direct.insertActivity(activity("act_old", "created", "2026-01-01T00:00:00.000Z"));
  mounted.collaboration.insertActivity(activity("act_new", "note", "2026-01-02T00:00:00.000Z"));
  const activityIds = direct.listActivity("tsk_1").map((row) => row.id);
  expect(activityIds.indexOf("act_new")).toBeLessThan(activityIds.indexOf("act_old"));
  expect(mounted.collaboration.humanBlockMarked("tsk_1")).toBe(false);
  direct.noteHumanBlock("tsk_1", "2026-01-05T00:00:00.000Z");
  direct.noteHumanBlock("tsk_1", "2026-01-06T00:00:00.000Z", "不应再记一条");
  expect(mounted.collaboration.listActivity("tsk_1").filter((row) => row.kind === "human_blocked")).toHaveLength(1);
  expect(direct.humanBlockMarked("tsk_1")).toBe(true);
  mounted.collaboration.insertActivity(activity("act_unblock", "human_unblocked", "2026-01-07T00:00:00.000Z"));
  expect(direct.humanBlockMarked("tsk_1")).toBe(false);
});

it("settles interrupted comment notifications without touching finished receipts", () => {
  const { desk, collaboration } = deskWith("direct");
  seedTask(desk);
  const sending = {
    stageId: "stg_send", stageName: "发送", stagePosition: 0, status: "pending", phase: "sending",
  };
  const checking = {
    stageId: "stg_check", stageName: "检查", stagePosition: 0, status: "pending", phase: "checking",
  };
  const sent = { stageId: "stg_sent", stageName: "已发", stagePosition: 1, status: "sent" };
  collaboration.insertComment(comment("cmt_object", "2026-01-01T00:00:00.000Z", { notification_json: JSON.stringify(sending) }));
  collaboration.insertComment(comment("cmt_array", "2026-01-01T00:00:01.000Z", { notification_json: JSON.stringify([checking, sent]) }));
  collaboration.insertComment(comment("cmt_done", "2026-01-01T00:00:02.000Z", { notification_json: JSON.stringify([sent]) }));
  collaboration.settleInterruptedCommentNotifications();
  expect(JSON.parse(collaboration.getComment("cmt_object")?.notification_json ?? "null")).toEqual([
    { stageId: "stg_send", stageName: "发送", stagePosition: 0, status: "unknown", reason: "unconfirmed" },
  ]);
  expect(JSON.parse(collaboration.getComment("cmt_array")?.notification_json ?? "null")).toEqual([
    { stageId: "stg_check", stageName: "检查", stagePosition: 0, status: "skipped", reason: "inspection_failed" },
    sent,
  ]);
  expect(JSON.parse(collaboration.getComment("cmt_done")?.notification_json ?? "null")).toEqual([sent]);
  expect(desk.collaboration.getComment("cmt_object")?.notification_json).toBe(collaboration.getComment("cmt_object")?.notification_json);
});

it("dedupes pending attachment deletes per backend and truncates failure text", () => {
  const { desk, collaboration: direct } = deskWith("direct");
  const mounted = desk.collaboration;
  seedTask(desk);
  direct.insertAttachment(attachment("att_1", "2026-01-01T00:00:00.000Z", "blob"));
  direct.enqueuePendingAttachmentDeletes([
    { storage_backend: "local", storage_key: "blob" },
    { storage_backend: "local", storage_key: "blob" },
    { storage_backend: "local", storage_key: "" },
    { storage_backend: "s3", storage_key: "blob" },
  ]);
  mounted.enqueuePendingAttachmentDelete("local", "other");
  expect(direct.countPendingAttachmentDeletes("local")).toBe(2);
  expect(mounted.countPendingAttachmentDeletes("s3")).toBe(1);
  expect(direct.listPendingAttachmentDeletes("local", 10).map((row) => row.storage_key).sort()).toEqual(["blob", "other"]);
  expect(mounted.listPendingAttachmentDeletes("s3", 10)).toHaveLength(1);

  const local = direct.listPendingAttachmentDeletes("local", 10).find((row) => row.storage_key === "blob")!;
  const longError = "x".repeat(240);
  direct.recordPendingAttachmentDeleteFailure(local.id, longError);
  const failed = mounted.listPendingAttachmentDeletes("local", 10).find((row) => row.id === local.id);
  const stored = desk.db.prepare("SELECT attempts, last_error FROM pending_attachment_deletes WHERE id = ?").get(local.id) as { attempts: number; last_error: string };
  expect(stored).toEqual({ attempts: 1, last_error: "x".repeat(200) });
  expect(failed?.storage_key).toBe("blob");
  expect(direct.listPendingAttachmentDeletes("local", 10).map((row) => row.storage_key)).toEqual(["other", "blob"]);
  mounted.deletePendingAttachmentDelete(local.id);
  expect(direct.listPendingAttachmentDeletes("local", 10).some((row) => row.id === local.id)).toBe(false);

  desk.tasks.deleteTask("tsk_1");
  expect(mounted.listPendingAttachmentDeletes("local", 10).some((row) => row.storage_key === "blob")).toBe(true);
});

it("stores evidence rows, criteria links, and acceptance checks from either entry", () => {
  const { desk, collaboration: direct } = deskWith("direct");
  const mounted = desk.collaboration;
  seedTask(desk);
  const run: CommentTurnRunRef = {
    id: "run_rej", connection_id: "con_1", paseo_endpoint_generation: 0, paseo_agent_id: "agt_1",
  };
  seedRun(desk, "tsk_1", { ...run, status: "rejected", finished_at: "2026-01-03T00:00:00.000Z" });
  direct.insertActivity(activity("act_rej", "stage_rejected", "2026-01-02T00:00:00.000Z"));
  expect(mounted.latestEvidenceCycleStart("tsk_1")).toBe("2026-01-03T00:00:00.000Z");

  const older: EvidenceInsertRow = {
    id: "evd_old", task_id: "tsk_1", task_stage_id: "stg_1", stage_run_id: "run_rej",
    kind: "note", status: "info", payload_json: "{\"title\":\"旧\"}", actor_type: "agent", actor_name: "代理",
    created_at: "2026-01-01T00:00:00.000Z",
  };
  const newer: EvidenceInsertRow = { ...older, id: "evd_new", payload_json: "{\"title\":\"新\"}", created_at: "2026-01-04T00:00:00.000Z" };
  direct.insertEvidenceRow(older, ["keep", "drop"]);
  mounted.insertEvidenceRow(newer, []);
  expect(direct.hasMappedEvidenceCriteriaLinks("tsk_1")).toBe(true);
  const listed = mounted.listEvidenceRows("tsk_1");
  expect(listed.map((row) => row.id)).toEqual(["evd_new", "evd_old"]);
  expect(listed[1]).toMatchObject({ stage_name: "阶段", run_attempt: 1 });
  expect(JSON.parse(listed[1]?.criteria_links_json ?? "null")).toEqual({ 0: "keep", 1: "drop" });
  expect(listed[0]?.criteria_links_json).toBe("{}");
  expect(direct.getEvidenceSummary("tsk_1", "2026-01-03T00:00:00.000Z")).toEqual({ total: 2, currentCycleTotal: 1 });
  expect(mounted.getEvidenceSummary("tsk_1", null)).toEqual({ total: 2, currentCycleTotal: 2 });

  direct.remapEvidenceCriteriaLinks("tsk_1", JSON.stringify({ keep: "kept" }));
  const remapped = JSON.parse(mounted.listEvidenceRows("tsk_1")[1]?.criteria_links_json ?? "null") as Record<string, string>;
  expect(remapped).toEqual({ 0: "kept" });
  expect(direct.hasMappedEvidenceCriteriaLinks("tsk_1")).toBe(true);

  expect(mounted.listAcceptanceChecks("tsk_1")).toEqual([]);
  direct.upsertAcceptanceCheck("tsk_1", "kept", "人", "2026-01-05T00:00:00.000Z");
  direct.upsertAcceptanceCheck("tsk_1", "kept", "后来的人", "2026-01-06T00:00:00.000Z");
  mounted.upsertAcceptanceCheck("tsk_1", "other", "人", "2026-01-05T00:00:00.000Z");
  expect(direct.listAcceptanceChecks("tsk_1")).toHaveLength(2);
  expect(direct.listAcceptanceChecks("tsk_1")).toEqual(expect.arrayContaining([
    { item_key: "kept", checked_by: "人", checked_at: "2026-01-05T00:00:00.000Z" },
    { item_key: "other", checked_by: "人", checked_at: "2026-01-05T00:00:00.000Z" },
  ]));
  mounted.deleteAcceptanceCheck("tsk_1", "other");
  expect(direct.listAcceptanceChecks("tsk_1")).toHaveLength(1);
  const before = desk.tasks.getTask("tsk_1")?.acceptance_checklist_revision;
  desk.tasks.resetAcceptanceChecks("tsk_1");
  expect(mounted.listAcceptanceChecks("tsk_1")).toEqual([]);
  expect(desk.tasks.getTask("tsk_1")?.acceptance_checklist_revision).toBe((before ?? 0) + 1);
  direct.clearAcceptanceChecks("tsk_1");
});
