import { afterEach, expect, it } from "vitest";
import { FolioStore } from "../server/store/index.js";
import { AuthStore, type RunTokenRow, type SessionRow, type TokenRow } from "../server/store/auth.js";

const open: FolioStore[] = [];

afterEach(() => {
  while (open.length) open.pop()?.close();
});

function deskWith(auth: "mounted" | "direct"): { desk: FolioStore; auth: AuthStore } {
  const desk = new FolioStore(":memory:");
  open.push(desk);
  return { desk, auth: auth === "mounted" ? desk.auth : new AuthStore(desk.db) };
}

const removedMethods = [
  "listTokens",
  "insertToken",
  "revokeToken",
  "findTokenByHash",
  "insertSession",
  "getSession",
  "deleteSession",
  "insertRunToken",
  "findRunTokenByHash",
  "getRunToken",
  "rebindRevokedRunToken",
  "listRunTokens",
  "revokeRunToken",
  "revokeRunTokens",
  "revokeTaskRunTokens",
  "activeRunTokens",
] as const;

function token(id: string, createdAt: string): TokenRow {
  return {
    id,
    name: id,
    token_hash: `hash-${id}`,
    token_prefix: id,
    scope: "admin",
    can_approve_human_stages: 1,
    permissions_json: JSON.stringify(["tasks:read"]),
    expires_at: null,
    created_at: createdAt,
    revoked_at: null,
  };
}

function session(id: string): SessionRow {
  return { id, csrf: `csrf-${id}`, created_at: "2026-01-01T00:00:00.000Z", expires_at: "2026-01-02T00:00:00.000Z" };
}

function insertProject(desk: FolioStore, id: string): void {
  const now = "2026-01-01T00:00:00.000Z";
  desk.db.prepare("INSERT INTO projects(id, name, created_at, updated_at) VALUES (?, '项目', ?, ?)").run(id, now, now);
}

function insertTask(desk: FolioStore, projectId: string, id: string): void {
  const now = "2026-01-01T00:00:00.000Z";
  desk.db.prepare(
    `INSERT INTO tasks(id, project_id, title, status, owner_type, owner_name, reviewer_name, created_at, updated_at)
     VALUES (?, ?, '任务', 'backlog', 'human', '人', '人', ?, ?)`,
  ).run(id, projectId, now, now);
}

function insertStageAndRun(desk: FolioStore, taskId: string, stageId: string, runId: string): void {
  const now = "2026-01-01T00:00:00.000Z";
  desk.db.prepare(
    `INSERT INTO task_stages(id, task_id, position, name, kind, created_at, updated_at)
     VALUES (?, ?, 0, '阶段', 'agent', ?, ?)`,
  ).run(stageId, taskId, now, now);
  desk.db.prepare(
    `INSERT INTO stage_runs(id, task_id, task_stage_id, attempt, kind, status, started_at, updated_at)
     VALUES (?, ?, ?, 1, 'agent', 'running', ?, ?)`,
  ).run(runId, taskId, stageId, now, now);
}

function runToken(id: string, stageRunId: string, taskId: string, createdAt: string): RunTokenRow {
  return {
    id,
    stage_run_id: stageRunId,
    task_id: taskId,
    token_hash: `hash-${id}`,
    actor_name: "运行",
    created_at: createdAt,
    revoked_at: null,
  };
}

it("keeps agent tokens and sessions on AuthStore, including the FolioStore mount", () => {
  const mounted = deskWith("mounted");
  const direct = new AuthStore(mounted.desk.db);
  for (const name of removedMethods) expect(name in mounted.desk).toBe(false);

  const older = token("tok_older", "2026-01-01T00:00:00.000Z");
  const newer = token("tok_newer", "2026-01-01T00:00:01.000Z");
  direct.insertToken(older);
  mounted.auth.insertToken(newer);
  expect(direct.listTokens()).toEqual([newer, older]);
  expect(mounted.auth.findTokenByHash(older.token_hash)).toEqual(older);
  expect(direct.findTokenByHash("missing")).toBeNull();

  mounted.auth.revokeToken(older.id, "2026-01-03T00:00:00.000Z");
  mounted.auth.revokeToken(older.id, "2026-01-04T00:00:00.000Z");
  expect(direct.findTokenByHash(older.token_hash)).toBeNull();
  expect(mounted.auth.listTokens().find((row) => row.id === older.id)?.revoked_at).toBe("2026-01-03T00:00:00.000Z");
  expect(direct.findTokenByHash(newer.token_hash)?.id).toBe(newer.id);

  const row = session("ses_1");
  direct.insertSession(row);
  expect(mounted.auth.getSession(row.id)).toEqual(row);
  expect(direct.getSession("missing")).toBeNull();
  mounted.auth.deleteSession(row.id);
  mounted.auth.deleteSession(row.id);
  expect(direct.getSession(row.id)).toBeNull();
});

it("scopes run-token revoke and rebind through either AuthStore entry", () => {
  const { desk, auth } = deskWith("direct");
  insertProject(desk, "prj_1");
  insertProject(desk, "prj_2");
  insertTask(desk, "prj_1", "tsk_1");
  insertTask(desk, "prj_2", "tsk_2");
  insertStageAndRun(desk, "tsk_1", "stg_1a", "run_1a");
  insertStageAndRun(desk, "tsk_1", "stg_1b", "run_1b");
  insertStageAndRun(desk, "tsk_2", "stg_2", "run_2");
  const early = runToken("rtok_early", "run_1a", "tsk_1", "2026-01-01T00:00:00.000Z");
  const later = runToken("rtok_later", "run_1a", "tsk_1", "2026-01-01T00:00:02.000Z");
  const otherRun = runToken("rtok_other_run", "run_1b", "tsk_1", "2026-01-01T00:00:01.000Z");
  const otherTask = runToken("rtok_other_task", "run_2", "tsk_2", "2026-01-01T00:00:00.000Z");
  auth.insertRunToken(early);
  desk.auth.insertRunToken(later);
  desk.auth.insertRunToken(otherRun);
  auth.insertRunToken(otherTask);

  expect(desk.auth.listRunTokens("run_1a").map((row) => row.id)).toEqual([early.id, later.id]);
  expect(auth.activeRunTokens("run_1a").map((row) => row.id)).toEqual([early.id, later.id]);
  expect(auth.findRunTokenByHash(early.token_hash)?.id).toBe(early.id);
  expect(desk.auth.getRunToken(early.id)?.revoked_at).toBeNull();

  auth.revokeRunToken(early.id, "2026-01-02T00:00:00.000Z");
  auth.revokeRunToken(early.id, "2026-01-05T00:00:00.000Z");
  expect(desk.auth.findRunTokenByHash(early.token_hash)).toBeNull();
  expect(auth.getRunToken(early.id)?.revoked_at).toBe("2026-01-05T00:00:00.000Z");
  expect(auth.activeRunTokens("run_1a").map((row) => row.id)).toEqual([later.id]);
  expect(auth.rebindRevokedRunToken(later.id, { id: "run_1b", task_id: "tsk_1" }, "仍有效")).toBe(false);
  expect(auth.rebindRevokedRunToken(early.id, { id: "run_2", task_id: "tsk_2" }, "跨任务")).toBe(false);
  expect(auth.rebindRevokedRunToken("missing", { id: "run_1b", task_id: "tsk_1" }, "不存在")).toBe(false);
  expect(auth.getRunToken(early.id)).toMatchObject({ stage_run_id: "run_1a", revoked_at: "2026-01-05T00:00:00.000Z" });

  expect(desk.auth.rebindRevokedRunToken(early.id, { id: "run_1b", task_id: "tsk_1" }, "重绑")).toBe(true);
  expect(auth.rebindRevokedRunToken(early.id, { id: "run_1a", task_id: "tsk_1" }, "再次")).toBe(false);
  expect(desk.auth.getRunToken(early.id)).toMatchObject({
    stage_run_id: "run_1b",
    task_id: "tsk_1",
    actor_name: "重绑",
    revoked_at: null,
  });
  expect(auth.activeRunTokens("run_1b").map((row) => row.id)).toEqual([early.id, otherRun.id]);
  expect(auth.findRunTokenByHash(early.token_hash)?.stage_run_id).toBe("run_1b");

  const stamped = "2026-01-06T00:00:00.000Z";
  auth.revokeRunTokens("run_1b", stamped);
  expect(desk.auth.activeRunTokens("run_1b")).toEqual([]);
  expect(auth.getRunToken(later.id)?.revoked_at).toBeNull();
  expect(auth.getRunToken(otherTask.id)?.revoked_at).toBeNull();
  expect(auth.listRunTokens("run_1b").every((row) => row.revoked_at === stamped)).toBe(true);

  desk.auth.revokeTaskRunTokens("tsk_1", "2026-01-07T00:00:00.000Z");
  expect(auth.getRunToken(later.id)?.revoked_at).toBe("2026-01-07T00:00:00.000Z");
  expect(auth.getRunToken(early.id)?.revoked_at).toBe(stamped);
  expect(auth.activeRunTokens("run_2").map((row) => row.id)).toEqual([otherTask.id]);
  expect(desk.auth.findRunTokenByHash(otherTask.token_hash)?.id).toBe(otherTask.id);
});
