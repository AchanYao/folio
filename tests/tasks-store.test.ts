import { afterEach, expect, it } from "vitest";
import { parseAcceptanceChecklist } from "@shared/acceptance-checklist.js";
import { DEFAULT_PROJECT_ID } from "@shared/default-project.js";
import { FolioStore } from "../server/store/index.js";
import { buildTaskRow } from "../server/domain/tasks/factory.js";
import { TasksStore, type TaskChangeEvent, type TaskInsert } from "../server/store/tasks.js";

const open: FolioStore[] = [];

afterEach(() => {
  while (open.length) open.pop()?.close();
});

const removedMethods = [
  "listProjects",
  "getProject",
  "ensureDefaultProject",
  "getDefaultProject",
  "insertProject",
  "updateProject",
  "touchProject",
  "deleteProject",
  "clearProjectDefaultTemplate",
  "countTasks",
  "listTasks",
  "listTasksByTemplate",
  "listTasksByWorkflow",
  "listTasksByWorkflowState",
  "getTask",
  "insertTask",
  "updateTask",
  "resetAcceptanceChecks",
  "deleteTask",
  "isCurrentWorkflowCompletion",
  "findTaskByExternalIdentity",
  "listTaskLinks",
  "getTaskLink",
  "insertTaskLink",
  "deleteTaskLink",
  "updateOwnedTaskLink",
  "listBlockLinks",
  "listAssociations",
  "getAssociation",
  "insertAssociation",
  "deleteAssociation",
  "getDispatchByKey",
  "getDispatch",
  "listDispatches",
  "listDispatchesByStates",
  "findInflight",
  "insertDispatch",
  "updateDispatch",
] as const;

const now = "2026-01-01T00:00:00.000Z";

function newDesk(): FolioStore {
  const desk = new FolioStore(":memory:");
  open.push(desk);
  return desk;
}

/** A second handle on the same database, outside FolioStore's commit layers. */
function directStore(desk: FolioStore, events: TaskChangeEvent[] = []): TasksStore {
  return new TasksStore(desk.db, desk.collaboration, {
    transaction: (fn) => desk.db.transaction(fn)(),
    appendTaskEvent: (event) => {
      events.push(event);
    },
  });
}

function seedTask(desk: FolioStore, overrides: Partial<TaskInsert> & { id: string }): void {
  const row = buildTaskRow({
    project_id: DEFAULT_PROJECT_ID,
    title: overrides.id,
    owner_name: "人",
    reviewer_name: "人",
    created_at: now,
    updated_at: now,
    ...overrides,
  });
  desk.tasks.insertTask(row);
}

it("keeps project and task reads and writes on the tasks store", () => {
  const desk = newDesk();
  for (const name of removedMethods) expect(name in desk).toBe(false);
  expect(desk.tasks).toBeInstanceOf(TasksStore);

  const project = desk.tasks.ensureDefaultProject();
  expect(project).toMatchObject({ id: DEFAULT_PROJECT_ID, default_cwd: "", max_concurrency: 0, worktree_enabled: 1 });
  desk.tasks.updateProject(project.id, { name: "改名", summary: "摘要", updated_at: "2026-02-01T00:00:00.000Z" });
  // A second default-project insert must not touch the row a human edited.
  expect(desk.tasks.ensureDefaultProject()).toMatchObject({ name: "改名", summary: "摘要", updated_at: "2026-02-01T00:00:00.000Z" });
  expect(desk.tasks.getDefaultProject()?.summary).toBe("摘要");
  expect(desk.tasks.getProject("prj_missing")).toBeNull();
  expect(desk.tasks.touchProject(project.id, "2026-03-01T00:00:00.000Z")).toBe(true);
  expect(desk.tasks.touchProject("prj_missing", now)).toBe(false);
  expect(desk.tasks.listProjects()[0]?.updated_at).toBe("2026-03-01T00:00:00.000Z");

  desk.tasks.insertProject({ id: "prj_2", name: "另一项目", summary: "", created_at: now, updated_at: now });
  expect(desk.tasks.listProjects().map((row) => row.id)).toEqual([DEFAULT_PROJECT_ID, "prj_2"]);
  desk.tasks.updateProject("prj_2", { name: "改名二", summary: "s", updated_at: now });
  expect(desk.tasks.getProject("prj_2")?.name).toBe("改名二");
  desk.tasks.updateProject("prj_missing", { name: "无", summary: "", updated_at: now });

  seedTask(desk, { id: "tsk_1", title: "核对空状态", description: "断线时保持空", next_action: "看板" });
  seedTask(desk, { id: "tsk_2", project_id: "prj_2", status: "done", priority: "high", workflow_state: "completed", updated_at: "2026-01-02T00:00:00.000Z" });
  expect(desk.tasks.countTasks()).toBe(2);
  expect(desk.tasks.getTask("tsk_1")?.project_name).toBe("改名");
  expect(desk.tasks.getTask("tsk_missing")).toBeNull();
  expect(desk.tasks.listTasks({}).map((row) => row.id)).toEqual(["tsk_2", "tsk_1"]);
  expect(desk.tasks.listTasks({ projectId: DEFAULT_PROJECT_ID }).map((row) => row.id)).toEqual(["tsk_1"]);
  expect(desk.tasks.listTasks({ status: "done", priority: "high", workflowState: "completed" }).map((row) => row.id)).toEqual(["tsk_2"]);
  expect(desk.tasks.listTasks({ q: "空状态" }).map((row) => row.id)).toEqual(["tsk_1"]);
  expect(desk.tasks.listTasks({ q: "断线" }).map((row) => row.id)).toEqual(["tsk_1"]);
  expect(desk.tasks.listTasks({ q: "看板" }).map((row) => row.id)).toEqual(["tsk_1"]);
  expect(desk.tasks.listTasks({ q: "改名" }).map((row) => row.id)).toEqual(["tsk_2", "tsk_1"]);

  desk.tasks.insertTask(buildTaskRow({
    id: "tsk_ext", project_id: DEFAULT_PROJECT_ID, title: "外部", owner_name: "人", reviewer_name: "人",
    created_at: now, updated_at: now, external_namespace: "github", external_ref: "42",
  }));
  expect(desk.tasks.findTaskByExternalIdentity(DEFAULT_PROJECT_ID, "github", "42")?.id).toBe("tsk_ext");
  expect(desk.tasks.findTaskByExternalIdentity(DEFAULT_PROJECT_ID, "github", "43")).toBeNull();
  expect(desk.tasks.findTaskByExternalIdentity("prj_2", "github", "42")).toBeNull();
});

it("reports status and workflow transitions from updateTask, joining the caller transaction", () => {
  const desk = newDesk();
  desk.tasks.ensureDefaultProject();
  seedTask(desk, { id: "tsk_1" });
  const batches: string[][] = [];
  desk.onCommit((batch) => batches.push(batch.events.map((event) => event.type)));

  desk.tasks.updateTask("tsk_1", { status: "in_progress", workflow_state: "running", updated_at: "2026-01-02T00:00:00.000Z" });
  expect(batches.flat()).toEqual(["task.status_changed", "workflow.state_changed"]);
  expect(desk.tasks.getTask("tsk_1")).toMatchObject({ status: "in_progress", workflow_state: "running", completed_at: null });

  // Two updates inside one caller transaction commit as one batch.
  desk.transaction(() => {
    desk.tasks.updateTask("tsk_1", { status: "awaiting_review", updated_at: "2026-01-03T00:00:00.000Z" });
    desk.tasks.updateTask("tsk_1", { workflow_state: "waiting_human", updated_at: "2026-01-03T00:00:01.000Z" });
  });
  expect(batches.slice(2)).toEqual([["task.status_changed", "workflow.state_changed"]]);

  desk.tasks.updateTask("tsk_missing", { status: "done", updated_at: now });
  expect(batches).toHaveLength(3);

  desk.collaboration.noteHumanBlock("tsk_1", "2026-01-03T00:00:02.000Z");
  desk.tasks.updateTask("tsk_1", { status: "blocked", updated_at: "2026-01-03T00:00:03.000Z" });
  expect(desk.collaboration.listActivity("tsk_1").some((row) => row.kind === "human_unblocked")).toBe(false);
  desk.tasks.updateTask("tsk_1", { status: "awaiting_review", updated_at: "2026-01-03T00:00:04.000Z" });
  expect(desk.collaboration.listActivity("tsk_1").filter((row) => row.kind === "human_unblocked")).toEqual([
    expect.objectContaining({ body: "任务状态已离开受阻。" }),
  ]);

  // A pending rejection survives only the queued entry into a stage.
  desk.tasks.updateTask("tsk_1", {
    current_stage_id: "tstg_1", current_run_id: null, workflow_state: "waiting_slot",
    pending_stage_rejection_json: "{\"reason\":\"改\"}", updated_at: "2026-01-03T00:00:05.000Z",
  });
  expect(desk.tasks.getTask("tsk_1")?.pending_stage_rejection_json).toBe("{\"reason\":\"改\"}");
  desk.tasks.updateTask("tsk_1", { workflow_state: "running", updated_at: "2026-01-03T00:00:06.000Z" });
  expect(desk.tasks.getTask("tsk_1")?.pending_stage_rejection_json).toBeNull();
});

it("carries acceptance checks and evidence links across an acceptance-criteria edit", () => {
  const desk = newDesk();
  desk.tasks.ensureDefaultProject();
  seedTask(desk, { id: "tsk_1", acceptance_criteria: "- 第一项\n- 第二项" });
  const [first, second] = parseAcceptanceChecklist("- 第一项\n- 第二项");
  desk.collaboration.upsertAcceptanceCheck("tsk_1", first!.itemKey, "人", now);
  desk.collaboration.upsertAcceptanceCheck("tsk_1", second!.itemKey, "人", now);
  desk.collaboration.insertEvidenceRow({
    id: "evd_1", task_id: "tsk_1", task_stage_id: null, stage_run_id: null, kind: "note", status: "info",
    payload_json: "{}", actor_type: "agent", actor_name: "代理", created_at: now,
  }, [first!.itemKey, second!.itemKey]);

  desk.tasks.updateTask("tsk_1", { acceptance_criteria: "- 第二项\n- 第三项", updated_at: "2026-01-02T00:00:00.000Z" });
  const [kept] = parseAcceptanceChecklist("- 第二项\n- 第三项");
  expect(desk.collaboration.listAcceptanceChecks("tsk_1")).toEqual([
    { item_key: kept!.itemKey, checked_by: "人", checked_at: now },
  ]);
  expect(desk.tasks.getTask("tsk_1")?.acceptance_checklist_revision).toBe(1);
  const links = desk.db
    .prepare("SELECT ref_position, item_key FROM task_evidence_criteria_links WHERE evidence_id = 'evd_1' ORDER BY ref_position")
    .all() as Array<{ ref_position: number; item_key: string | null }>;
  // The detached link stays empty: re-adding the same text later must not revive the human's mapping.
  expect(links).toEqual([{ ref_position: 0, item_key: null }, { ref_position: 1, item_key: kept!.itemKey }]);
  desk.tasks.updateTask("tsk_1", { acceptance_criteria: "- 第一项\n- 第二项\n- 第三项", updated_at: "2026-01-03T00:00:00.000Z" });
  expect(desk.collaboration.listAcceptanceChecks("tsk_1").map((row) => row.item_key)).toEqual([kept!.itemKey]);
  expect(desk.db.prepare("SELECT item_key FROM task_evidence_criteria_links WHERE ref_position = 0").get())
    .toEqual({ item_key: null });

  desk.tasks.resetAcceptanceChecks("tsk_1");
  expect(desk.collaboration.listAcceptanceChecks("tsk_1")).toEqual([]);
  expect(desk.tasks.getTask("tsk_1")?.acceptance_checklist_revision).toBe(3);
});

it("queues attachment deletions when a task or project is deleted", () => {
  const desk = newDesk();
  desk.tasks.ensureDefaultProject();
  seedTask(desk, { id: "tsk_1" });
  seedTask(desk, { id: "tsk_2" });
  for (const [id, key] of [["att_1", "tasks/tsk_1/a.txt"], ["att_2", "tasks/tsk_2/b.txt"]]) {
    desk.collaboration.insertAttachment({
      id: id!, task_id: id === "att_1" ? "tsk_1" : "tsk_2", stage_run_id: null, filename: "a.txt",
      mime_type: "text/plain", size_bytes: 1, sha256: "x", storage_backend: "local", storage_key: key!,
      uploaded_by_type: "human", uploaded_by_name: "人", created_at: now,
    });
  }
  desk.db.prepare(
    "INSERT INTO stage_prompt_confirmations(id, task_id, task_stage_id, stage_run_id, connection_id, endpoint_generation, agent_id, prompt, created_at) VALUES (1, 'tsk_1', 'tstg_1', 'run_1', 'con_1', 0, 'agt_1', 'p', ?)",
  ).run(now);

  desk.tasks.deleteTask("tsk_1");
  expect(desk.tasks.getTask("tsk_1")).toBeNull();
  expect(desk.collaboration.listPendingAttachmentDeletes("local", 10).map((row) => row.storage_key)).toEqual(["tasks/tsk_1/a.txt"]);
  expect(desk.db.prepare("SELECT COUNT(*) AS n FROM stage_prompt_confirmations").get()).toEqual({ n: 0 });

  desk.tasks.deleteProject(DEFAULT_PROJECT_ID);
  expect(desk.tasks.getProject(DEFAULT_PROJECT_ID)).toBeNull();
  expect(desk.collaboration.listPendingAttachmentDeletes("local", 10).map((row) => row.storage_key).sort())
    .toEqual(["tasks/tsk_1/a.txt", "tasks/tsk_2/b.txt"]);
});

it("keeps task links on the tasks store, including the self-link guard", () => {
  const desk = newDesk();
  desk.tasks.ensureDefaultProject();
  seedTask(desk, { id: "tsk_1", created_at: "2026-01-01T00:00:00.000Z" });
  seedTask(desk, { id: "tsk_2", created_at: "2026-01-02T00:00:00.000Z" });
  desk.db.prepare("INSERT INTO task_stages(id, task_id, position, name, kind, created_at, updated_at) VALUES ('tstg_1', 'tsk_1', 0, '阶段', 'agent', ?, ?)").run(now, now);

  desk.tasks.insertTaskLink({
    id: "lnk_1", source_task_id: "tsk_1", target_task_id: "tsk_2", relation: "blocks",
    unlock_stage_id: "tstg_1", created_by: "人", created_at: now,
  });
  expect(desk.tasks.listTaskLinks("tsk_2")).toEqual([expect.objectContaining({ id: "lnk_1", unlock_stage_id: "tstg_1" })]);
  expect(desk.tasks.getTaskLink("lnk_1")).toMatchObject({ relation: "blocks" });
  expect(desk.tasks.getTaskLink("lnk_missing")).toBeNull();
  expect(desk.tasks.listBlockLinks().map((row) => row.id)).toEqual(["lnk_1"]);

  expect(desk.tasks.updateOwnedTaskLink("tsk_2", "lnk_1", "relates_to", "tstg_1")).toMatchObject({ relation: "relates_to", unlock_stage_id: null });
  expect(desk.tasks.listBlockLinks()).toEqual([]);
  expect(desk.tasks.updateOwnedTaskLink("tsk_other", "lnk_1", "blocks", "tstg_1")).toBeNull();
  expect(desk.tasks.updateOwnedTaskLink("tsk_1", "lnk_missing", "blocks", "tstg_1")).toBeNull();

  // Legacy rows predate the CHECK constraint; re-pointing one must still be refused.
  desk.db.pragma("ignore_check_constraints = ON");
  desk.tasks.insertTaskLink({
    id: "lnk_self", source_task_id: "tsk_1", target_task_id: "tsk_1", relation: "relates_to",
    unlock_stage_id: null, created_by: "人", created_at: now,
  });
  desk.db.pragma("ignore_check_constraints = OFF");
  expect(() => desk.tasks.updateOwnedTaskLink("tsk_1", "lnk_self", "blocks", "tstg_1"))
    .toThrow(expect.objectContaining({ status: 400, code: "self_link" }));
  expect(desk.tasks.getTaskLink("lnk_self")).toMatchObject({ relation: "relates_to" });
  desk.tasks.deleteTaskLink("lnk_1");
  expect(desk.tasks.listTaskLinks("tsk_1").map((row) => row.id)).toEqual(["lnk_self"]);
});

it("keeps session associations and dispatch records on the tasks store", () => {
  const desk = newDesk();
  desk.tasks.ensureDefaultProject();
  seedTask(desk, { id: "tsk_1", updated_at: "2026-01-01T00:00:00.000Z" });
  seedTask(desk, { id: "tsk_2", updated_at: "2026-01-02T00:00:00.000Z" });

  desk.tasks.insertAssociation({ id: "asc_1", task_id: "tsk_1", connection_id: "con_1", agent_id: "agt_1", agent_title: "代理", created_at: now });
  expect(desk.tasks.listAssociations("tsk_1")).toEqual([expect.objectContaining({ id: "asc_1", agent_title: "代理" })]);
  expect(desk.tasks.getAssociation("tsk_1", "con_1", "agt_1")?.id).toBe("asc_1");
  expect(desk.tasks.getAssociation("tsk_1", "con_1", "agt_2")).toBeNull();
  desk.tasks.deleteAssociation("asc_1");
  expect(desk.tasks.listAssociations("tsk_1")).toEqual([]);

  const dispatch = {
    id: "dsp_1", task_id: "tsk_1", connection_id: "con_1", agent_id: "agt_1", agent_title: "代理",
    idempotency_key: "task:tsk_1:1", message_id: "msg_1", prompt: "开始", state: "reserved" as const,
    paseo_status: null, last_message: null, error: null, allow_interrupt: 0, created_at: now, updated_at: now,
  };
  desk.tasks.insertDispatch(dispatch);
  desk.tasks.insertDispatch({ ...dispatch, id: "dsp_2", task_id: "tsk_2", idempotency_key: "task:tsk_2:1", state: "running", paseo_status: "idle" });
  expect(desk.tasks.getDispatchByKey("task:tsk_1:1")?.id).toBe("dsp_1");
  expect(desk.tasks.getDispatchByKey("task:missing")).toBeNull();
  expect(desk.tasks.getDispatch("dsp_2")).toMatchObject({ state: "running", paseo_status: "idle" });
  expect(desk.tasks.listDispatches("tsk_1").map((row) => row.id)).toEqual(["dsp_1"]);
  expect(desk.tasks.listDispatchesByStates(["reserved", "running"]).map((row) => row.id).sort()).toEqual(["dsp_1", "dsp_2"]);
  expect(desk.tasks.listDispatchesByStates([])).toEqual([]);
  expect(desk.tasks.findInflight("tsk_2", "agt_1")?.id).toBe("dsp_2");
  expect(desk.tasks.findInflight("tsk_1", "agt_1")?.id).toBe("dsp_1");

  desk.tasks.updateDispatch("dsp_1", { state: "send_failed", error: "断线", updated_at: "2026-01-03T00:00:00.000Z" });
  expect(desk.tasks.getDispatch("dsp_1")).toMatchObject({
    state: "send_failed", error: "断线", message_id: "msg_1", updated_at: "2026-01-03T00:00:00.000Z",
  });
  expect(desk.tasks.findInflight("tsk_1", "agt_1")).toBeNull();
  desk.tasks.updateDispatch("dsp_missing", { state: "send_failed", updated_at: now });
});

it("keeps listTasksByTemplate and the direct store aligned with the mounted entry", () => {
  const desk = newDesk();
  desk.tasks.ensureDefaultProject();
  seedTask(desk, { id: "tsk_1", template_id: "wfl_1", created_at: "2026-01-02T00:00:00.000Z" });
  seedTask(desk, { id: "tsk_2", template_id: "wfl_1", created_at: "2026-01-01T00:00:00.000Z" });
  seedTask(desk, { id: "tsk_3", created_at: "2026-01-03T00:00:00.000Z" });
  expect(desk.tasks.listTasksByTemplate("wfl_1").map((row) => row.id)).toEqual(["tsk_2", "tsk_1"]);
  expect(desk.tasks.listTasksByTemplate("wfl_missing")).toEqual([]);

  const direct = directStore(desk);
  expect(direct.getTask("tsk_1")?.title).toBe("tsk_1");
  expect(direct.listProjects().map((row) => row.id)).toEqual([DEFAULT_PROJECT_ID]);
  direct.updateTask("tsk_1", { title: "改名", updated_at: "2026-01-04T00:00:00.000Z" });
  expect(desk.tasks.getTask("tsk_1")?.title).toBe("改名");
  direct.deleteTaskLink("lnk_missing");
});

it("keeps workflow-scoped task reads and the project default-template clear on the tasks store", () => {
  const desk = newDesk();
  desk.tasks.ensureDefaultProject();
  desk.tasks.insertProject({ id: "prj_2", name: "另一项目", summary: "", created_at: now, updated_at: now, default_template_id: "wfl_1" });
  desk.tasks.updateProject(DEFAULT_PROJECT_ID, { name: "改名", summary: "", updated_at: now, default_template_id: "wfl_1" });
  desk.tasks.updateProject("prj_2", { name: "另一项目", summary: "", updated_at: now, default_template_id: "wfl_2" });
  const direct = directStore(desk);
  direct.clearProjectDefaultTemplate("wfl_1");
  expect(desk.tasks.getProject(DEFAULT_PROJECT_ID)?.default_template_id).toBeNull();
  expect(desk.tasks.getProject("prj_2")?.default_template_id).toBe("wfl_2");

  seedTask(desk, { id: "tsk_b", created_at: "2026-01-02T00:00:00.000Z", workflow_state: "waiting_slot" });
  seedTask(desk, { id: "tsk_a", created_at: "2026-01-01T00:00:00.000Z", workflow_state: "waiting_slot" });
  seedTask(desk, { id: "tsk_c", project_id: "prj_2", created_at: "2026-01-03T00:00:00.000Z", workflow_state: "waiting_dependencies" });
  expect(direct.listTasksByWorkflow(DEFAULT_PROJECT_ID, "waiting_slot").map((row) => row.id)).toEqual(["tsk_a", "tsk_b"]);
  expect(direct.listTasksByWorkflow(DEFAULT_PROJECT_ID, "waiting_slot")[1]).toMatchObject({ id: "tsk_b", project_name: "改名" });
  expect(desk.tasks.listTasksByWorkflow("prj_2", "waiting_slot")).toEqual([]);
  expect(desk.tasks.listTasksByWorkflowState("waiting_slot").map((row) => row.id)).toEqual(["tsk_a", "tsk_b"]);
  expect(direct.listTasksByWorkflowState("waiting_dependencies").map((row) => row.id)).toEqual(["tsk_c"]);

  desk.db.prepare("UPDATE tasks SET status = 'done', workflow_state = 'completed' WHERE id = 'tsk_a'").run();
  const accepted = (id: string) => desk.db.prepare(
    "INSERT INTO activity(id, task_id, actor_type, actor_name, kind, body, created_at) VALUES (?, 'tsk_a', 'human', '人', 'accepted', '', ?)",
  ).run(id, now);
  accepted("act_1");
  accepted("act_2");
  expect(desk.tasks.isCurrentWorkflowCompletion("tsk_a", "act_2")).toBe(true);
  expect(direct.isCurrentWorkflowCompletion("tsk_a", "act_1")).toBe(false);
  expect(direct.isCurrentWorkflowCompletion("tsk_b", "act_2")).toBe(false);
});
