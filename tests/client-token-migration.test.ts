import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { hashToken } from "../server/crypto.js";
import { TOKEN_PERMISSIONS } from "../shared/token-permissions.js";
import { FolioStore } from "../server/store/index.js";
import type { OpenedFolio } from "../server/open.js";
import { openFolio } from "../server/open.js";
import { fixturePassphrase, authed, cleanup, FakeSession, login } from "./helpers.js";

type Auth = { cookie: string; csrf: string };
type RpcBody = {
  result?: {
    tools?: Array<{ name?: string }>;
    content?: Array<{ text?: string }>;
    isError?: boolean;
  };
  error?: { code?: number; message?: string };
};
type TaskDetailBody = {
  task: {
    ownerName: string;
    ownerType: string;
    ownerAgentKey: string | null;
    status: string;
    currentStageId: string | null;
    currentRunId: string | null;
    closedBy: string | null;
    closeReason: string | null;
  };
  artifacts: Array<{ createdBy: string }>;
  activity: Array<{ id: string; actorName: string; kind: string; body: string }>;
  comments: Array<{ id: string; actorName: string; body: string }>;
  attachments: Array<{ uploadedByName: string }>;
  links: Array<{ createdBy: string }>;
  runs: Array<{ deliveredBy: string | null; deliverySummary: string | null; status: string }>;
};

const opened: Array<{ root: string; close: () => Promise<void> }> = [];

afterEach(async () => {
  while (opened.length) {
    const item = opened.pop();
    if (!item) break;
    await item.close();
    await cleanup(item.root);
  }
});

const LEGACY = {
  workerLive: "desk_legacy_worker_live_9f2c1d7a3b",
  adminLive: "desk_legacy_admin_live_5e8a4c2b6d",
  workerRevoked: "desk_legacy_worker_revoked_1a7f3d9c5b",
  adminRevoked: "desk_legacy_admin_revoked_8c4b2e6d1a",
} as const;

const T0 = "2020-01-01T00:00:00.000Z";

function openLegacyDesk(root: string): OpenedFolio {
  return openFolio(
    { DESK_DEMO: "0", DESK_DATA_DIR: root },
    { opener: () => new FakeSession(), waitTimeoutMs: 30 },
  );
}

async function humanJson(desk: OpenedFolio, auth: Auth, method: string, pathname: string, body?: unknown): Promise<Response> {
  return await desk.app.request(`http://localhost${pathname}`, authed(auth, {
    method,
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  }));
}

async function rpc(desk: OpenedFolio, token: string, id: number, method: string, params: unknown): Promise<{ status: number; body: RpcBody }> {
  const response = await desk.app.request("http://localhost/api/agent/v1/mcp", {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id, method, params }),
  });
  return { status: response.status, body: await response.json() as RpcBody };
}

async function restTasks(desk: OpenedFolio, token: string): Promise<Response> {
  return await desk.app.request("http://localhost/api/agent/v1/tasks", {
    headers: { authorization: `Bearer ${token}` },
  });
}

function toolPayload<T>(body: RpcBody): T {
  return JSON.parse(body.result?.content?.[0]?.text ?? "{}") as T;
}

function columnNames(desk: OpenedFolio, table: string): string[] {
  const columns = desk.store.db.pragma(`table_info(${table})`) as Array<{ name: string }>;
  return columns.map((column) => column.name);
}

async function createdId(response: Response, key: "project" | "template" | "task"): Promise<string> {
  const body = await response.json() as Record<typeof key, { id: string }>;
  return body[key].id;
}

async function detail(desk: OpenedFolio, auth: Auth, taskId: string): Promise<TaskDetailBody> {
  const response = await humanJson(desk, auth, "GET", `/api/tasks/${taskId}`);
  expect(response.status).toBe(200);
  return await response.json() as TaskDetailBody;
}

/**
 * Recreates the last identity-backed schema: agent_identities plus agent_tokens
 * keyed by agent_key. Everything else (tasks, comments, runs) already has the
 * current shape, which keeps this fixture focused on the migration under test.
 */
function seedLegacyAccount(root: string): void {
  const store = new FolioStore(path.join(root, "desk.sqlite"));
  try {
    store.db.exec(`
      CREATE TABLE agent_identities (
        id TEXT PRIMARY KEY,
        agent_key TEXT NOT NULL UNIQUE,
        display_name TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
      DROP TABLE agent_tokens;
      CREATE TABLE agent_tokens (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        agent_key TEXT NOT NULL REFERENCES agent_identities(agent_key),
        token_hash TEXT NOT NULL UNIQUE,
        token_prefix TEXT NOT NULL,
        scope TEXT NOT NULL DEFAULT 'task_worker',
        can_approve_human_stages INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL,
        revoked_at TEXT
      );
    `);
    store.db.prepare("INSERT INTO agent_identities(id, agent_key, display_name, created_at) VALUES (?, ?, ?, ?)")
      .run("idn_legacy", "legacy-agent-key", "旧代理身份", T0);
    const insertToken = store.db.prepare(`INSERT INTO agent_tokens(
      id, name, agent_key, token_hash, token_prefix, scope, can_approve_human_stages, created_at, revoked_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`);
    for (const [id, name, secret, scope, canApprove, createdAt, revokedAt] of [
      ["tok_legacy_worker_live", "旧工作者", LEGACY.workerLive, "task_worker", 0, "2019-05-01T00:00:00.000Z", null],
      ["tok_legacy_admin_live", "旧管理员", LEGACY.adminLive, "admin", 0, "2019-05-02T00:00:00.000Z", null],
      ["tok_legacy_worker_revoked", "旧吊销工作者", LEGACY.workerRevoked, "task_worker", 0, "2019-05-03T00:00:00.000Z", "2019-06-01T00:00:00.000Z"],
      ["tok_legacy_admin_revoked", "旧吊销管理员", LEGACY.adminRevoked, "admin", 1, "2019-05-04T00:00:00.000Z", "2019-06-02T00:00:00.000Z"],
    ] as const) {
      insertToken.run(id, name, "legacy-agent-key", hashToken(secret), secret.slice(0, 12), scope, canApprove, createdAt, revokedAt);
    }

    store.db.prepare("INSERT INTO projects(id, name, summary, created_at, updated_at) VALUES (?, ?, ?, ?, ?)")
      .run("prj_legacy", "旧项目", "", T0, T0);
    const insertTask = store.db.prepare(`INSERT INTO tasks(
      id, project_id, title, description, status, owner_type, owner_name, owner_agent_key,
      reviewer_name, next_action, acceptance_criteria, current_stage_id, workflow_state,
      closed_at, closed_by, close_reason, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
    insertTask.run("tsk_legacy_owner", "prj_legacy", "旧负责人任务", "", "backlog", "agent", "  旧负责人（原文）  ", "legacy-agent-key", "旧验收人", "", "", null, "idle", null, null, null, T0, T0);
    insertTask.run("tsk_legacy_closed", "prj_legacy", "旧结单任务", "", "done", "human", "旧负责人", null, "旧验收人", "", "", "tstg_legacy", "completed", "2020-01-02T00:00:00.000Z", "旧结单人", "旧结单原因", T0, T0);
    insertTask.run("tsk_legacy_peer", "prj_legacy", "旧关联任务", "", "backlog", "agent", "", "legacy-agent-key", "旧验收人", "", "", null, "idle", null, null, null, T0, T0);

    store.db.prepare(`INSERT INTO task_stages(
      id, task_id, source_stage_id, position, name, kind, status, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run("tstg_legacy", "tsk_legacy_closed", null, 0, "旧阶段", "agent", "delivered", T0, T0);
    store.db.prepare(`INSERT INTO stage_runs(
      id, task_id, task_stage_id, attempt, kind, status, delivery_summary, delivered_by, started_at, finished_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run("run_legacy", "tsk_legacy_closed", "tstg_legacy", 1, "agent", "delivered", "旧交付摘要", "旧交付者", T0, T0, T0);

    store.db.prepare(`INSERT INTO comments(
      id, task_id, stage_run_id, actor_type, actor_name, body, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?)`)
      .run("cmt_legacy", "tsk_legacy_owner", null, "agent", "旧评论者", "旧评论", T0);
    store.db.prepare(`INSERT INTO activity(
      id, task_id, actor_type, actor_name, kind, body, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?)`)
      .run("act_legacy", "tsk_legacy_owner", "agent", "旧活动者", "stage_delivered", "旧动态", T0);
    store.db.prepare(`INSERT INTO artifacts(
      id, task_id, label, href, created_by, created_at
    ) VALUES (?, ?, ?, ?, ?, ?)`)
      .run("art_legacy", "tsk_legacy_owner", "旧产物", "https://example.test/legacy", "旧产物者", T0);
    store.db.prepare(`INSERT INTO attachments(
      id, task_id, stage_run_id, filename, mime_type, size_bytes, sha256, storage_backend, storage_key,
      uploaded_by_type, uploaded_by_name, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run("att_legacy", "tsk_legacy_owner", null, "旧附件.txt", "text/plain", 3, "abc", "local", "legacy/att", "agent", "旧附件者", T0);
    store.db.prepare(`INSERT INTO task_links(
      id, source_task_id, target_task_id, relation, created_by, created_at
    ) VALUES (?, ?, ?, ?, ?, ?)`)
      .run("lnk_legacy", "tsk_legacy_owner", "tsk_legacy_peer", "relates_to", "旧关联者", T0);
  } finally {
    store.close();
  }
}

function legacyState(desk: OpenedFolio) {
  const task = (id: string) => {
    const row = desk.store.tasks.getTask(id);
    if (!row) throw new Error(`missing task ${id}`);
    return {
      id: row.id,
      owner_type: row.owner_type,
      owner_name: row.owner_name,
      owner_agent_key: row.owner_agent_key,
      closed_at: row.closed_at,
      closed_by: row.closed_by,
      close_reason: row.close_reason,
    };
  };
  return {
    tokens: desk.store.auth.listTokens().map((row) => ({ ...row })).sort((a, b) => a.id.localeCompare(b.id)),
    tasks: ["tsk_legacy_owner", "tsk_legacy_closed", "tsk_legacy_peer"].map(task),
    comments: desk.store.collaboration.listComments("tsk_legacy_owner")
      .filter((row) => row.id === "cmt_legacy")
      .map((row) => ({ id: row.id, actor_name: row.actor_name, body: row.body })),
    activity: desk.store.collaboration.listActivity("tsk_legacy_owner")
      .filter((row) => row.id === "act_legacy")
      .map((row) => ({ id: row.id, actor_name: row.actor_name, kind: row.kind })),
    artifacts: desk.store.collaboration.listArtifacts("tsk_legacy_owner")
      .filter((row) => row.id === "art_legacy")
      .map((row) => ({ id: row.id, created_by: row.created_by })),
    attachments: desk.store.collaboration.listAttachments("tsk_legacy_owner")
      .filter((row) => row.id === "att_legacy")
      .map((row) => ({ id: row.id, uploaded_by_name: row.uploaded_by_name })),
    links: desk.store.tasks.listTaskLinks("tsk_legacy_owner")
      .filter((row) => row.id === "lnk_legacy")
      .map((row) => ({ id: row.id, created_by: row.created_by })),
    runs: desk.store.runs.listStageRuns("tsk_legacy_closed")
      .filter((row) => row.id === "run_legacy")
      .map((row) => ({ id: row.id, delivered_by: row.delivered_by, delivery_summary: row.delivery_summary })),
    identityTable: desk.store.db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'agent_identities'").get(),
    tokenForeignKeys: desk.store.db.pragma("foreign_key_list(agent_tokens)"),
    foreignKeyViolations: desk.store.db.pragma("foreign_key_check"),
  };
}

describe("client token migration", () => {
  it("migrates identity-backed tokens and every legacy author through reopen", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "folio-client-token-"));
    seedLegacyAccount(root);

    const first = openLegacyDesk(root);
    opened.push({ root, close: first.close });
    const passphrase = fixturePassphrase(first.store);
    const auth = await login(first.app, passphrase);

    // The identity table and the token-to-identity join are gone, with no dangling key.
    expect(first.store.db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'agent_identities'").get()).toBeUndefined();
    expect(first.store.db.pragma("foreign_key_check")).toEqual([]);
    expect(first.store.db.pragma("foreign_key_list(agent_tokens)")).toEqual([]);
    expect(columnNames(first, "agent_tokens")).not.toContain("agent_key");

    // Exact row metadata survives the rebuild; every migrated token is a saved admin
    // that may manage human-only stages, regardless of its old worker/admin scope.
    const fullPermissionsJson = JSON.stringify(TOKEN_PERMISSIONS);
    const byId = Object.fromEntries(first.store.auth.listTokens().map((row) => [row.id, { ...row }]));
    expect(byId).toEqual({
      tok_legacy_worker_live: {
        id: "tok_legacy_worker_live",
        name: "旧工作者",
        token_hash: hashToken(LEGACY.workerLive),
        token_prefix: LEGACY.workerLive.slice(0, 12),
        scope: "admin",
        can_approve_human_stages: 1,
        permissions_json: fullPermissionsJson,
        expires_at: null,
        created_at: "2019-05-01T00:00:00.000Z",
        revoked_at: null,
      },
      tok_legacy_admin_live: {
        id: "tok_legacy_admin_live",
        name: "旧管理员",
        token_hash: hashToken(LEGACY.adminLive),
        token_prefix: LEGACY.adminLive.slice(0, 12),
        scope: "admin",
        can_approve_human_stages: 1,
        permissions_json: fullPermissionsJson,
        expires_at: null,
        created_at: "2019-05-02T00:00:00.000Z",
        revoked_at: null,
      },
      tok_legacy_worker_revoked: {
        id: "tok_legacy_worker_revoked",
        name: "旧吊销工作者",
        token_hash: hashToken(LEGACY.workerRevoked),
        token_prefix: LEGACY.workerRevoked.slice(0, 12),
        scope: "admin",
        can_approve_human_stages: 1,
        permissions_json: fullPermissionsJson,
        expires_at: null,
        created_at: "2019-05-03T00:00:00.000Z",
        revoked_at: "2019-06-01T00:00:00.000Z",
      },
      tok_legacy_admin_revoked: {
        id: "tok_legacy_admin_revoked",
        name: "旧吊销管理员",
        token_hash: hashToken(LEGACY.adminRevoked),
        token_prefix: LEGACY.adminRevoked.slice(0, 12),
        scope: "admin",
        can_approve_human_stages: 1,
        permissions_json: fullPermissionsJson,
        expires_at: null,
        created_at: "2019-05-04T00:00:00.000Z",
        revoked_at: "2019-06-02T00:00:00.000Z",
      },
    });
    expect(first.store.auth.findTokenByHash(hashToken(LEGACY.workerLive))?.id).toBe("tok_legacy_worker_live");
    expect(first.store.auth.findTokenByHash(hashToken(LEGACY.adminLive))?.id).toBe("tok_legacy_admin_live");
    expect(first.store.auth.findTokenByHash(hashToken(LEGACY.workerRevoked))).toBeNull();
    expect(first.store.auth.findTokenByHash(hashToken(LEGACY.adminRevoked))).toBeNull();

    // The legacy owner is now a human owner, blank names were filled from the
    // identity before it was dropped, and prior authors are untouched.
    const ownerDetail = await detail(first, auth, "tsk_legacy_owner");
    expect(ownerDetail.task).toMatchObject({
      ownerName: "  旧负责人（原文）  ",
      ownerType: "human",
      ownerAgentKey: null,
    });
    expect((await detail(first, auth, "tsk_legacy_peer")).task).toMatchObject({ ownerName: "旧代理身份", ownerType: "human", ownerAgentKey: null });
    expect(ownerDetail.comments.find((row) => row.id === "cmt_legacy")).toMatchObject({ actorName: "旧评论者", body: "旧评论" });
    expect(ownerDetail.activity.find((row) => row.id === "act_legacy")).toMatchObject({ actorName: "旧活动者", kind: "stage_delivered" });
    expect(ownerDetail.artifacts).toEqual([expect.objectContaining({ createdBy: "旧产物者" })]);
    expect(ownerDetail.attachments).toEqual([expect.objectContaining({ uploadedByName: "旧附件者" })]);
    expect(ownerDetail.links).toEqual([expect.objectContaining({ createdBy: "旧关联者" })]);

    const closedDetail = await detail(first, auth, "tsk_legacy_closed");
    expect(closedDetail.task).toMatchObject({
      ownerName: "旧负责人",
      ownerType: "human",
      closedBy: "旧结单人",
      closeReason: "旧结单原因",
    });
    expect(closedDetail.runs.find((row) => row.status === "delivered")).toMatchObject({
      deliveredBy: "旧交付者",
      deliverySummary: "旧交付摘要",
    });

    // Migrated tokens are name-only administrators: token.name is the actor in MCP.
    const workerTools = await rpc(first, LEGACY.workerLive, 1, "tools/list", {});
    expect(workerTools.status).toBe(200);
    expect(workerTools.body.result?.tools?.map((tool) => tool.name)).toEqual(expect.arrayContaining(["list_projects", "approve_stage", "add_comment"]));
    const workerProjects = await rpc(first, LEGACY.workerLive, 2, "tools/call", { name: "list_projects", arguments: {} });
    expect(workerProjects.body.result?.isError).toBeUndefined();
    const comment = await rpc(first, LEGACY.workerLive, 3, "tools/call", {
      name: "add_comment",
      arguments: { taskId: "tsk_legacy_owner", body: "迁移后的评论" },
    });
    expect(comment.status).toBe(200);
    const commentPayload = toolPayload<{ comment: { actorName: string } }>(comment.body);
    expect(commentPayload.comment.actorName).toBe("旧工作者");

    expect((await restTasks(first, LEGACY.workerLive)).status).toBe(200);
    expect((await restTasks(first, LEGACY.adminLive)).status).toBe(200);

    // Revoked rows stay revoked across both transports.
    for (const token of [LEGACY.workerRevoked, LEGACY.adminRevoked]) {
      expect((await rpc(first, token, 4, "tools/list", {})).status).toBe(401);
      expect((await restTasks(first, token)).status).toBe(401);
    }

    // Identities are gone from the human API as well.
    expect((await humanJson(first, auth, "GET", "/api/identities")).status).toBe(404);
    expect((await humanJson(first, auth, "POST", "/api/identities", { displayName: "新身份" })).status).toBe(404);

    // The migrated owner stays an editable human field.
    const patched = await humanJson(first, auth, "PATCH", "/api/tasks/tsk_legacy_owner", { ownerName: "新负责人" });
    expect(patched.status).toBe(200);
    const patchedBody = await patched.json() as { task: { ownerName: string; ownerType: string; ownerAgentKey: string | null } };
    expect(patchedBody.task).toMatchObject({ ownerName: "新负责人", ownerType: "human", ownerAgentKey: null });

    // A migrated admin token can drive a managed human-only stage and signs the
    // resulting delivery/activity with token.name.
    const project = await humanJson(first, auth, "POST", "/api/projects", { name: "旧令牌审批" });
    expect(project.status).toBe(201);
    const projectId = await createdId(project, "project");
    const template = await humanJson(first, auth, "POST", "/api/templates", {
      name: "人工阶段",
      stages: [{ name: "人工验收", kind: "human_only", position: 0 }],
    });
    expect(template.status).toBe(201);
    const templateId = await createdId(template, "template");
    for (const [secret, actorName] of [[LEGACY.workerLive, "旧工作者"], [LEGACY.adminLive, "旧管理员"]] as const) {
      const task = await humanJson(first, auth, "POST", "/api/tasks", {
        projectId,
        title: `旧令牌审批任务：${actorName}`,
        description: "",
        templateId,
      });
      expect(task.status).toBe(201);
      const taskId = await createdId(task, "task");
      expect((await humanJson(first, auth, "POST", `/api/tasks/${taskId}/start`, {})).status).toBe(200);
      const waiting = (await detail(first, auth, taskId)).task;
      expect(waiting.status).toBe("awaiting_review");
      expect(waiting.currentStageId).toBeTruthy();
      expect(waiting.currentRunId).toBeTruthy();
      const approved = await rpc(first, secret, 5, "tools/call", {
        name: "approve_stage",
        arguments: {
          taskId,
          stageId: waiting.currentStageId,
          expectedRunId: waiting.currentRunId,
          summary: `${actorName}代点`,
        },
      });
      expect(approved.body.result?.isError).toBeUndefined();
      expect(toolPayload<{ task: { status: string } }>(approved.body).task.status).toBe("done");
      const approvedDetail = await detail(first, auth, taskId);
      expect(approvedDetail.runs.find((row) => row.status === "delivered")).toMatchObject({ deliveredBy: actorName });
      expect(approvedDetail.activity.find((row) => row.kind === "accepted")).toMatchObject({
        actorName,
        body: `${actorName} 验收通过。`,
      });
    }

    // Revoking a migrated token through the human API still takes effect on both transports.
    expect((await humanJson(first, auth, "DELETE", "/api/tokens/tok_legacy_worker_live")).status).toBe(200);
    expect((await rpc(first, LEGACY.workerLive, 7, "tools/list", {})).status).toBe(401);
    expect((await restTasks(first, LEGACY.workerLive)).status).toBe(401);

    const baseline = legacyState(first);

    // Reopen twice: migration is idempotent and keeps the same metadata, authors,
    // hashes, owners, and clean foreign keys each time.
    opened.pop();
    await first.close();
    const second = openLegacyDesk(root);
    opened.push({ root, close: second.close });
    expect(legacyState(second)).toEqual(baseline);
    expect((await restTasks(second, LEGACY.workerLive)).status).toBe(401);

    opened.pop();
    await second.close();
    const third = openLegacyDesk(root);
    opened.push({ root, close: third.close });
    expect(legacyState(third)).toEqual(baseline);
    expect((await restTasks(third, LEGACY.adminLive)).status).toBe(200);
    expect((await rpc(third, LEGACY.workerLive, 6, "tools/list", {})).status).toBe(401);
    expect((await rpc(third, LEGACY.workerRevoked, 6, "tools/list", {})).status).toBe(401);
  }, 30_000);

  it("upgrades the older pre-scope token table without a scope column", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "folio-client-token-prescope-"));
    const file = path.join(root, "desk.sqlite");
    const base = new FolioStore(file);
    const secret = "desk_pre_scope_client_2b8e4f6a";
    try {
      base.db.exec(`
        CREATE TABLE agent_identities (
          id TEXT PRIMARY KEY,
          agent_key TEXT NOT NULL UNIQUE,
          display_name TEXT NOT NULL,
          created_at TEXT NOT NULL
        );
        DROP TABLE agent_tokens;
        CREATE TABLE agent_tokens (
          id TEXT PRIMARY KEY,
          name TEXT NOT NULL,
          agent_key TEXT NOT NULL REFERENCES agent_identities(agent_key),
          token_hash TEXT NOT NULL UNIQUE,
          token_prefix TEXT NOT NULL,
          created_at TEXT NOT NULL,
          revoked_at TEXT
        );
      `);
      base.db.prepare("INSERT INTO agent_identities(id, agent_key, display_name, created_at) VALUES (?, ?, ?, ?)")
        .run("idn_pre_scope", "pre-scope-key", "早期身份", "2018-01-01T00:00:00.000Z");
      base.db.prepare("INSERT INTO agent_tokens(id, name, agent_key, token_hash, token_prefix, created_at, revoked_at) VALUES (?, ?, ?, ?, ?, ?, NULL)")
        .run("tok_pre_scope", "早期客户端", "pre-scope-key", hashToken(secret), secret.slice(0, 12), "2018-01-02T00:00:00.000Z");
    } finally {
      base.close();
    }

    const desk = openLegacyDesk(root);
    opened.push({ root, close: desk.close });
    expect(desk.store.auth.listTokens()).toEqual([{
      id: "tok_pre_scope",
      name: "早期客户端",
      token_hash: hashToken(secret),
      token_prefix: secret.slice(0, 12),
      scope: "admin",
      can_approve_human_stages: 1,
      permissions_json: JSON.stringify(TOKEN_PERMISSIONS),
      expires_at: null,
      created_at: "2018-01-02T00:00:00.000Z",
      revoked_at: null,
    }]);
    expect(desk.store.db.pragma("foreign_key_check")).toEqual([]);
    expect(desk.store.db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'agent_identities'").get()).toBeUndefined();
    expect(columnNames(desk, "agent_tokens")).not.toContain("agent_key");
    expect((await rpc(desk, secret, 1, "tools/list", {})).status).toBe(200);
    expect((await restTasks(desk, secret)).status).toBe(200);

    opened.pop();
    await desk.close();
    const reopened = openLegacyDesk(root);
    opened.push({ root, close: reopened.close });
    expect((await rpc(reopened, secret, 2, "tools/list", {})).status).toBe(200);
    expect(reopened.store.db.pragma("foreign_key_check")).toEqual([]);
    expect(reopened.store.auth.listTokens()[0]).toMatchObject({ id: "tok_pre_scope", scope: "admin", can_approve_human_stages: 1 });
  }, 30_000);
});