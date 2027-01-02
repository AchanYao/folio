import { createHash } from "node:crypto";
import { execFile } from "node:child_process";
import { once } from "node:events";
import { createReadStream, createWriteStream, openAsBlob } from "node:fs";
import { mkdir, mkdtemp, readFile, readdir, stat, truncate, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { pipeline } from "node:stream/promises";
import { promisify } from "node:util";
import { getRequestListener } from "@hono/node-server";
import { afterEach, describe, expect, it } from "vitest";
import { tools } from "../cli/mcp-tools.js";
import { hashToken } from "../server/crypto.js";
import { FolioStore } from "../server/store/index.js";
import type { OpenedFolio } from "../server/open.js";
import { openFolio } from "../server/open.js";
import { MAX_ATTACHMENT_BYTES } from "../server/storage/attachments.js";
import { fixturePassphrase, authed, bindRunToken, catalogConnectionFor, cleanup, FakeSession, login, setProjectConcurrencyPool, withStoredRpcVersion, withStoredVersion } from "./helpers.js";

const opened: Array<{ root: string; close: () => Promise<void> }> = [];

afterEach(async () => {
  while (opened.length) {
    const item = opened.pop();
    if (!item) break;
    await item.close();
    await cleanup(item.root);
  }
});

const STAGE_TOOLS = [
  "get_task_context",
  "get_task_comments",
  "get_stage_runs",
  "get_linked_task",
  "add_comment",
  "update_comment_status",
  "add_artifact",
  "add_evidence",
  "submit_review_brief",
  "get_review_brief",
  "deliver_stage",
  "wait_for_task_events",
];

const DISPATCH_TOOLS = ["get_dispatch_context", "dispatch_task"];

const ADMIN_TOOLS = [
  "get_inbox",
  "list_projects",
  "create_project",
  "update_project",
  "get_scheduling_settings",
  "update_scheduling_settings",
  "get_timeout_settings",
  "update_timeout_settings",
  "list_templates",
  "create_template",
  "update_template",
  "delete_template",
  "list_tasks",
  "create_task",
  "update_task",
  "close_task",
  "start_workflow",
  "attach_session",
  "dispatch_from_session",
  "patch_task_workflow",
  "approve_stage",
  "reject_stage",
  "reset_reject_count",
  "link_tasks",
  "unlink_tasks",
  "list_connections",
  "ingest_external_event",
  "list_external_events",
  "list_schedules",
  "preview_task_template_migration",
  "migrate_task_template",
  "get_model_switch_config",
  "update_model_switch_config",
  "test_model_switch",
  "list_model_switch_events",
  "list_task_events",
  "cancel_stage_wait",
  "create_setup_task",
  "get_dispatch_config",
  "update_dispatch_config",
  "list_task_types",
  "create_task_type",
  "update_task_type",
  "get_project_metrics",
  "list_roles",
  "get_role",
  "create_role",
  "update_role",
  "delete_role",
  "list_prompt_templates",
  "get_prompt_template",
  "create_prompt_template",
  "update_prompt_template",
  "delete_prompt_template",
];

describe("agent mcp and admin", () => {
  it.each(["Human REST", "Agent Admin REST", "MCP"] as const)("preserves task name fields through %s and reopening the database", async (surface) => {
    const desk = await boot(new FakeSession());
    const auth = await login(desk.app, desk.passphrase);
    const adminName = "Task name contract client";
    const token = await issueToken(desk, auth, adminName);
    const { humanName } = await (await humanJson(desk, auth, "GET", "/api/auth/me")).json();
    const project = await humanJson(desk, auth, "POST", "/api/projects", { name: "Task name contract project" });
    expect(project.status).toBe(201);
    const { project: { id: projectId } } = await project.json();
    const send = async (method: "POST" | "PATCH" | "GET", input: Record<string, unknown> = {}, taskId?: string) => {
      if (surface === "MCP") {
        const name = method === "POST" ? "create_task" : method === "PATCH" ? "update_task" : "get_task_context";
        const { status, body } = await rpc(desk, token, 1, "tools/call", { name, arguments: { ...input, ...(taskId ? { taskId } : {}) } });
        expect(status).toBe(200);
        expect(toolFailed(body)).toBe(false);
        return toolJson(body).task!;
      }
      const base = surface === "Human REST" ? "/api/tasks" : "/api/agent/v1/tasks";
      const url = taskId ? `${base}/${taskId}` : base;
      const payload = method === "GET" ? undefined : input;
      const response = surface === "Human REST" ? await humanJson(desk, auth, method, url, payload) : await agentJson(desk, token, method, url, payload);
      expect(response.status).toBe(method === "POST" ? 201 : 200);
      return (await response.json()).task;
    };

    const defaults = await send("POST", { projectId, title: "Default names" });
    const actor = surface === "Human REST" ? humanName : adminName;
    expect(defaults).toMatchObject({ ownerName: actor, reviewerName: actor });
    const initial = { ownerName: "Initial owner ALPHA", reviewerName: "Initial reviewer BETA" };
    const created = await send("POST", { projectId, title: "Explicit names", ...initial });
    expect(created).toMatchObject(initial);
    const id = created.id!;
    const legacy = { ownerName: "Legacy owner GAMMA", reviewerName: "Legacy reviewer DELTA" };
    expect(await send("PATCH", legacy, id)).toMatchObject(legacy);
    expect(await send("GET", {}, id)).toMatchObject(legacy);
    const webEdit = await humanJson(desk, auth, "PATCH", `/api/tasks/${id}`, {
      title: "Search title anchor", description: "Search description anchor", nextAction: "Search next anchor", acceptanceCriteria: "Verify saved properties",
    });
    expect(webEdit.status).toBe(200);
    expect(await send("GET", {}, id)).toMatchObject({ ...legacy, title: "Search title anchor" });

    for (const [q, matches] of [[legacy.ownerName, false], [legacy.reviewerName, false], ["title anchor", true],
      ["description anchor", true], ["next anchor", true], ["name contract project", true]] as const) {
      const result = await humanJson(desk, auth, "GET", `/api/tasks?q=${encodeURIComponent(q)}`);
      expect(result.status).toBe(200);
      const { tasks } = await result.json() as { tasks: { id: string }[] };
      expect(tasks.some((task) => task.id === id), q).toBe(matches);
    }

    const reopened = new FolioStore(desk.store.db.name);
    try {
      expect(reopened.tasks.getTask(id)).toMatchObject({ owner_name: legacy.ownerName, reviewer_name: legacy.reviewerName, title: "Search title anchor" });
    } finally { reopened.close(); }
  });

  it.each(["human REST", "Admin REST", "Admin MCP"] as const)("rejects the retired task status through %s", async (surface) => {
    const desk = await boot(new FakeSession());
    const auth = await login(desk.app, desk.passphrase);
    const admin = await issueToken(desk, auth, "Status contract admin");
    const projectId = await makeProject(desk, auth, "Task status contract", await connect(desk, auth));
    const send = async (op: "list" | "create" | "update", status: string, taskId?: string) => {
      const input = op === "list" ? { projectId, status } : op === "create" ? { projectId, title: "Task status cutover", status } : { status };
      if (surface === "Admin MCP") {
        const { body } = await rpc(desk, admin, 1, "tools/call", {
          name: `${op}_${op === "list" ? "tasks" : "task"}`, arguments: { ...input, ...(taskId ? { taskId } : {}) },
        });
        const data = toolJson(body);
        return { status: toolStatus(body), data, error: data };
      }
      const base = surface === "human REST" ? "/api/tasks" : "/api/agent/v1/tasks";
      const uri = op === "list" ? `${base}?projectId=${projectId}&status=${status}` : taskId ? `${base}/${taskId}` : base;
      const method = op === "list" ? "GET" : op === "create" ? "POST" : "PATCH";
      const payload = op === "list" ? undefined : input;
      const res = surface === "human REST" ? await humanJson(desk, auth, method, uri, payload) : await agentJson(desk, admin, method, uri, payload);
      const data = await res.json();
      return { status: res.status, data, error: data.error };
    };

    const created = await send("create", "backlog");
    expect(created.data).toMatchObject({ task: { status: "backlog", workflowState: "idle" } });
    const taskId = created.data.task!.id as string;
    const before = desk.store.tasks.listTasks({ projectId });
    const activity = desk.store.collaboration.listActivity(taskId);
    for (const op of ["list", "create", "update"] as const) {
      expect.soft(await send(op, "ready", op === "update" ? taskId : undefined), op)
        .toMatchObject({ status: 400, error: { code: "bad_status" } });
    }
    expect(desk.store.tasks.listTasks({ projectId })).toEqual(before);
    expect(desk.store.collaboration.listActivity(taskId)).toEqual(activity);
    expect((await send("update", "in_progress", taskId)).data).toMatchObject({ task: { status: "in_progress" } });
    expect((await send("update", "backlog", taskId)).data).toMatchObject({ task: { status: "backlog" } });
    for (const status of ["", "backlog"]) {
      expect((await send("list", status)).data).toMatchObject({ tasks: [{ id: taskId, status: "backlog" }] });
    }
    const res = await humanJson(desk, auth, "GET", "/api/projects");
    const { projects } = await res.json();
    expect(projects.find((p: { id: string }) => p.id === projectId)?.counts).toEqual({
      backlog: 1, in_progress: 0, blocked: 0, awaiting_review: 0, done: 0, closed: 0,
    });
  });

  it("lists a new Backlog task in the worker CLI and promotes it when progress is reported", async () => {
    const desk = await boot(new FakeSession());
    const auth = await login(desk.app, desk.passphrase);
    const token = await issueToken(desk, auth, "CLI status check");
    const project = await makeProject(desk, auth, "CLI status check", await connect(desk, auth));
    const task = await makeTask(desk, auth, project, "CLI fixture", null);
    const service = createServer(getRequestListener(desk.app.fetch)).listen(0, "127.0.0.1");
    try {
      await once(service, "listening");
      const address = service.address();
      if (!address || typeof address === "string") throw new Error("CLI fixture did not bind");
      const env = { ...process.env, FOLIO_BASE_URL: `http://127.0.0.1:${address.port}`, FOLIO_TOKEN: token };
      const cli = (...args: string[]) => promisify(execFile)(process.execPath, ["--import", "tsx", "cli/desk.ts", "tasks", ...args], { env });
      expect((await cli("list")).stdout).toContain(`backlog\t${task}\tCLI fixture\t`);
      await cli("progress", "--id", task, "--note", "Working on it", "--next", "Verify");
      expect((await cli("list")).stdout).toBe(`in_progress\t${task}\tCLI fixture\tVerify\n`);
      expect(desk.store.tasks.getTask(task)).toMatchObject({ status: "in_progress", workflow_state: "idle" });
    } finally {
      const closed = once(service, "close");
      service.close();
      await closed;
    }
  });

  it("streams attachments directly over HTTP without a Folio CLI or consumer site", async () => {
    const desk = await boot(new FakeSession());
    const auth = await login(desk.app, desk.passphrase);
    const project = await makeProject(desk, auth, "HTTP attachment migration", await connect(desk, auth));
    const template = await makeTemplate(desk, auth, [stage("等待", "human_only", 0)]);
    const own = await makeTask(desk, auth, project, "本任务", template);
    const linked = await makeTask(desk, auth, project, "一跳", null);
    const secondHop = await makeTask(desk, auth, project, "两跳", null);
    for (const [from, to] of [[own, linked], [linked, secondHop]]) {
      expect((await humanJson(desk, auth, "POST", `/api/tasks/${from}/links`, { targetTaskId: to, relation: "relates_to" })).status).toBe(201);
    }
    expect((await humanJson(desk, auth, "POST", `/api/tasks/${own}/start`, {})).status).toBe(200);
    const run = desk.store.tasks.getTask(own)!.current_run_id!;
    const token = bindRunToken(desk.store, run);
    const admin = await issueToken(desk, auth, "HTTP fixture admin");
    const home = path.join(desk.root, "consumer #1");
    await mkdir(home);
    let hits = 0;
    const listen = getRequestListener(desk.app.fetch);
    const service = createServer((req, res) => { hits++; void listen(req, res); }).listen(0, "127.0.0.1");
    try {
      await once(service, "listening");
      const address = service.address();
      if (!address || typeof address === "string") throw new Error("attachment fixture did not bind");
      const base = `http://127.0.0.1:${address.port}`;
      const config = path.join(home, "personal.json");
      const missing = path.join(home, "missing.json");
      const filePair = { FOLIO_CONFIG_PATH: config };
      const stageEnv = { FOLIO_STAGE_RUN_ID: run, FOLIO_TOKEN: token, FOLIO_BASE_URL: base,
        DESK_URL: "https://legacy.invalid", DESK_TOKEN: "legacy-decoy", FOLIO_CONFIG_PATH: missing };
      const text = path.join(home, "note #1.txt");
      const png = path.resolve("docs/screenshots/demo-task.png");
      const exact = path.join(home, "exact.bin");
      const empty = path.join(home, "empty.bin");
      const over = path.join(home, "over.bin");
      const cap = 25 * 1024 * 1024;
      await writeFile(text, "Folio agent HTTP 中文\n");
      for (const [file, size] of [[exact, cap], [empty, 0], [over, cap + 1]] as const) {
        await writeFile(file, "");
        await truncate(file, size);
      }

      const upload = async (target: string, file: string, mime: string, env: NodeJS.ProcessEnv) => {
        const body = new FormData();
        body.set("file", await openAsBlob(file, { type: mime }), path.basename(file));
        return directAttachment(env, home, [target, "attachments"], { method: "POST", body }, 201);
      };
      const saved = async (target: string, file: string, mime: string, env: NodeJS.ProcessEnv) => {
        const raw = await (await upload(target, file, mime, env)).text();
        expect([token, admin].some((secret) => raw.includes(secret))).toBe(false);
        const { attachment } = JSON.parse(raw) as { attachment: { id: string; sha256: string; sizeBytes: number } };
        expect(attachment.id).toMatch(/^att_/);
        expect(attachment.sha256).toBe(await hashFile(file));
        return attachment;
      };
      const download = async (segments: string[], env: NodeJS.ProcessEnv, sha: string, name: string) => {
        const response = await directAttachment(env, home, segments);
        if (!response.body) throw new Error("missing download stream");
        const file = path.join(home, name);
        await pipeline(response.body, createWriteStream(file, { flags: "wx" }));
        expect(await hashFile(file)).toBe(sha);
        expect(Number(response.headers.get("content-length"))).toBe((await stat(file)).size);
      };

      const note = await saved(own, text, "text/plain", stageEnv);
      const downloadNote = [own, "attachments", note.id];
      await download(downloadNote, stageEnv, note.sha256, "note.out");
      await writeFile(config, JSON.stringify({ baseUrl: base, token: admin }), { mode: 0o600 });
      const image = await saved(linked, png, "image/png", {
        ...filePair, FOLIO_TASK_ID: linked, FOLIO_TOKEN: " ", FOLIO_BASE_URL: "https://stage.invalid",
        DESK_URL: "https://legacy.invalid", DESK_TOKEN: "legacy-decoy",
      });
      const readUrl = `${base}/api/agent/v1/tasks/${own}/context?mode=stage`;
      const firstRead = await fetch(readUrl, { headers: { authorization: `Bearer ${token}` } });
      expect(firstRead.status).toBe(200);
      const view = await firstRead.json() as { readMore: { attachments: string } };
      expect(view).toMatchObject({ attachments: [{ id: note.id }], links: [{ peer: { id: linked }, peerAttachmentsCount: 1 }] });
      expect(view.readMore.attachments).toContain("GET /api/agent/v1/tasks/{taskId}/attachments/{attachmentId}");
      expect(view.readMore.attachments).toContain("GET /api/agent/v1/tasks/{taskId}/linked/{linkedTaskId}/attachments/{attachmentId}");
      expect(view.readMore.attachments).not.toMatch(/folioctl|folio attachment/);
      expect(view.readMore.attachments).not.toContain(token);
      const reread = await rpc(desk, token, 1, "tools/call", { name: "get_task_context", arguments: { mode: "stage" } });
      expect(toolJson(reread.body)).toMatchObject({ readMore: { attachments: view.readMore.attachments } });
      await download([own, "linked", linked, "attachments", image.id], stageEnv, image.sha256, "linked.png");
      const other = await saved(secondHop, text, "text/plain", { FOLIO_BASE_URL: base, FOLIO_TOKEN: admin });
      const large = await saved(own, exact, "application/octet-stream", stageEnv);
      expect(large.sizeBytes).toBe(cap);
      await download([own, "attachments", large.id], stageEnv, large.sha256, "exact.out");
      const beforeRejected = desk.store.collaboration.listAttachments(own).length;
      await expect(upload(own, empty, "application/octet-stream", stageEnv)).rejects.toThrow(/^HTTP 400 bad_file$/);
      await expect(upload(own, over, "application/octet-stream", stageEnv)).rejects.toThrow(/^HTTP 413 too_large$/);
      expect(desk.store.collaboration.listAttachments(own)).toHaveLength(beforeRejected);

      // Outside stages, choose address and identity separately; an invalid config
      // file must not affect a complete environment pair.
      await writeFile(missing, "not JSON");
      for (const [index, env] of [
        { FOLIO_BASE_URL: base, FOLIO_TOKEN: admin, DESK_URL: "https://legacy.invalid", DESK_TOKEN: "wrong", FOLIO_CONFIG_PATH: missing },
        { DESK_URL: base, DESK_TOKEN: admin, FOLIO_CONFIG_PATH: missing },
        { ...filePair, FOLIO_BASE_URL: base },
        { ...filePair, FOLIO_TOKEN: admin },
      ].entries()) await download(downloadNote, env, note.sha256, `credential-${index}.out`);

      const start = hits;
      await writeFile(path.join(home, "mcp_servers.json"), JSON.stringify({ mcpServers: { folio: { url: base, token: admin } } }));
      await writeFile(path.join(home, "owner-passphrase.txt"), admin, { mode: 0o600 });
      await writeFile(path.join(home, "folio-server.json"), JSON.stringify({ url: base }));
      for (const env of [
        { FOLIO_HOME: home, DESK_DATA_DIR: home },
        { ...stageEnv, ...filePair, FOLIO_BASE_URL: "", DESK_URL: base, DESK_TOKEN: admin },
        { ...stageEnv, ...filePair, FOLIO_BASE_URL: `file:///${token}` },
      ]) await expect(directAttachment(env, home, downloadNote)).rejects.toThrow(/^Invalid Folio attachment configuration$/);
      expect(hits).toBe(start);
      await expect(directAttachment(stageEnv, home, [linked, "attachments", image.id])).rejects.toThrow(/^HTTP 403/);
      await expect(directAttachment(stageEnv, home, [own, "linked", secondHop, "attachments", other.id])).rejects.toThrow(/^HTTP 403/);
      for (const identity of ["invalid-fixture-token", token]) {
        if (identity === token) desk.store.auth.revokeRunTokens(run, new Date().toISOString());
        await expect(directAttachment({ ...stageEnv, ...filePair, FOLIO_TOKEN: identity }, home, downloadNote)).rejects.toThrow(/^HTTP 401(?: [a-z_]+)?$/);
      }
      expect(hits - start).toBe(4);
      expect(await readdir(home)).not.toContain(".folio");
    } finally {
      const { promise, resolve, reject } = Promise.withResolvers<void>();
      service.close((error) => error ? reject(error) : resolve());
      await promise;
    }
  }, 30_000);

  it.each(["REST", "MCP"] as const)("validates and persists the template reuse preference through Admin %s", async (surface) => {
    const desk = await boot(new FakeSession());
    const auth = await login(desk.app, desk.passphrase);
    const admin = await issueToken(desk, auth, "模板管理员");
    const save = async (input: object, id?: string) => {
      if (surface === "REST") {
        const reply = await agentJson(desk, admin, id ? "PATCH" : "POST", `/api/agent/v1/templates${id ? `/${id}` : ""}`, input);
        return { status: reply.status, data: await reply.json() };
      }
      const { body } = await rpc(desk, admin, 1, "tools/call", {
        name: id ? "update_template" : "create_template", arguments: { ...input, ...(id ? { templateId: id } : {}) },
      });
      return { status: toolStatus(body), data: toolJson(body) };
    };
    const fields = { name: "复用策略", stages: [stage("验收", "human_only", 0)] };
    const before = desk.store.templates.listWorkflowTemplates();
    expect(await save({ ...fields, reuseStageAgent: "true" })).toMatchObject({ status: 400 });
    expect(desk.store.templates.listWorkflowTemplates()).toEqual(before);
    const created = await save(fields);
    expect(created).toMatchObject({ status: surface === "REST" ? 201 : 200, data: { template: { reuseStageAgent: true } } });
    const id = created.data.template.id as string;
    expect((await save({ reuseStageAgent: false }, id)).data).toMatchObject({ template: { reuseStageAgent: false } });
    expect((await save({ name: "更新名称" }, id)).data).toMatchObject({ template: { name: "更新名称", reuseStageAgent: false } });
    const saved = desk.store.templates.getWorkflowTemplate(id);
    expect(await save({ name: "不能写入", reuseStageAgent: null }, id)).toMatchObject({ status: 400 });
    expect(desk.store.templates.getWorkflowTemplate(id)).toEqual(saved);
    expect((await save({ reuseStageAgent: true }, id)).data).toMatchObject({ template: { reuseStageAgent: true } });
    expect((await save({ name: "保持开启" }, id)).data).toMatchObject({ template: { name: "保持开启", reuseStageAgent: true } });
  });

  it("reserves closing for admin, validates the requested run, and disallows reopening", async () => {
    const desk = await boot(new FakeSession());
    const auth = await login(desk.app, desk.passphrase);
    const project = await makeProject(desk, auth, "Closure contract", await connect(desk, auth));
    const template = await makeTemplate(desk, auth, [stage("Scope", "human_only", 0)]);
    const taskId = await makeTask(desk, auth, project, "Decided against", template);
    const doneId = await makeTask(desk, auth, project, "Approved work", template);
    const plainId = await makeTask(desk, auth, project, "Unstaged work", null);
    const admin = await issueToken(desk, auth, "Closure admin");
    expect((await humanJson(desk, auth, "POST", `/api/tasks/${doneId}/start`, {})).status).toBe(200);
    expect((await humanJson(desk, auth, "POST", `/api/tasks/${doneId}/accept`, { expectedRunId: desk.store.tasks.getTask(doneId)!.current_run_id })).status).toBe(200);
    expect((await humanJson(desk, auth, "POST", `/api/tasks/${taskId}/start`, {})).status).toBe(200);
    const expectedRunId = desk.store.tasks.getTask(taskId)!.current_run_id!;
    const run = bindRunToken(desk.store, expectedRunId);
    const close = `/api/agent/v1/tasks/${taskId}/close`;
    const args = { taskId, expectedRunId, reason: "Vendor shipped it" };
    for (const token of [run]) {
      expect(toolNames((await rpc(desk, token, 1, "tools/list", {})).body)).not.toContain("close_task");
      const rejected = await rpc(desk, token, 2, "tools/call", { name: "close_task", arguments: args });
      expect(JSON.parse(rejected.body.result!.content![0]!.text!)).toMatchObject({ status: 403, code: "forbidden" });
      const http = await agentJson(desk, token, "POST", close, args);
      expect(http.status).toBe(403);
      expect(await http.json()).toMatchObject({ error: { code: "forbidden" } });
    }
    const listed = (await rpc(desk, admin, 3, "tools/list", {})).body.result!.tools!.find((item) => item.name === "close_task")!;
    expect(listed.inputSchema).toMatchObject({ type: "object", required: ["taskId", "reason"], properties: { expectedRunId: { type: ["string", "null"] } } });
    for (const key of ["oneOf", "anyOf", "allOf", "not"]) expect(listed.inputSchema).not.toHaveProperty(key);
    for (const [body, status, code] of [
      [{}, 400, "bad_field"],
      [{ ...args, reason: "    " }, 400, "bad_field"],
      [{ ...args, reason: "x".repeat(4001) }, 400, "bad_field"],
      [{ reason: args.reason }, 400, "expected_run_required"],
      [{ ...args, expectedRunId: "previous" }, 409, "stale_run"],
    ] as const) {
      const invalid = await agentJson(desk, admin, "POST", close, body);
      expect(invalid.status).toBe(status);
      expect(await invalid.json()).toMatchObject({ error: { code } });
    }
    const done = await agentJson(desk, admin, "POST", `/api/agent/v1/tasks/${doneId}/close`, args);
    expect(done.status).toBe(409);
    expect(await done.json()).toMatchObject({ error: { code: "already_done" } });
    expect((await humanJson(desk, auth, "POST", "/api/tasks", { projectId: project, title: "Fake closed", status: "closed" })).status).toBe(400);
    expect(toolStatus((await rpc(desk, admin, 4, "tools/call", { name: "create_task", arguments: { projectId: project, title: "Fake closed", status: "closed" } })).body)).toBe(400);
    expect((await agentJson(desk, admin, "PATCH", `/api/agent/v1/tasks/${taskId}`, { status: "closed" })).status).toBe(400);
    expect((await humanJson(desk, auth, "PATCH", `/api/tasks/${taskId}`, { status: "closed" })).status).toBe(400);
    expect(toolStatus((await rpc(desk, admin, 5, "tools/call", { name: "update_task", arguments: { taskId, status: "closed" } })).body)).toBe(400);
    const response = await rpc(desk, admin, 6, "tools/call", { name: "close_task", arguments: args });
    expect(toolStatus(response.body)).toBe(200);
    expect(JSON.parse(response.body.result!.content![0]!.text!)).toMatchObject({ task: { status: "closed", closeReason: args.reason }, canceledRunIds: [expectedRunId] });
    expect((await agentJson(desk, admin, "POST", `/api/agent/v1/tasks/${plainId}/close`, { reason: "Not needed" })).status).toBe(200);
    const before = desk.store.tasks.getTask(taskId);
    const repeated = await agentJson(desk, admin, "POST", close, { ...args, reason: "Replace original" });
    expect(repeated.status).toBe(409);
    expect(await repeated.json()).toMatchObject({ error: { code: "already_closed" } });
    const reopened = await humanJson(desk, auth, "PATCH", `/api/tasks/${taskId}`, { status: "backlog" });
    expect(reopened.status).toBe(409);
    expect(await reopened.json()).toMatchObject({ error: { code: "task_closed" } });
    const reopenTool = await rpc(desk, admin, 7, "tools/call", { name: "update_task", arguments: { taskId, status: "backlog" } });
    expect(JSON.parse(reopenTool.body.result!.content![0]!.text!)).toMatchObject({ status: 409, code: "task_closed" });
    expect(desk.store.tasks.getTask(taskId)).toEqual(before);
  });

  it.each(["REST", "MCP"] as const)("archives an eligible closed Workspace through Admin %s", async (transport) => {
    const session = new FakeSession();
    session.holdWaits = true;
    const desk = await boot(session);
    const auth = await login(desk.app, desk.passphrase);
    const project = await makeProject(desk, auth, "Archive on close", await connect(desk, auth));
    const response = await humanJson(desk, auth, "POST", "/api/templates", {
      name: "Archive on close", catalogConnectionId: catalogConnectionFor(desk.store),
      stages: [stage("Implement", "agent", 0)], archiveWorkspaceOnWorkflowComplete: true, archiveAgentOnStageDeliver: true,
    });
    expect(response.status).toBe(201);
    const template = (await response.json()).template.id;
    const taskId = await makeTask(desk, auth, project, "No longer needed", template);
    const admin = await issueToken(desk, auth, "Archive on close");
    expect((await humanJson(desk, auth, "POST", `/api/tasks/${taskId}/start`, {})).status).toBe(200);
    const run = desk.store.runs.getStageRun(desk.store.tasks.getTask(taskId)!.current_run_id!)!;
    expect(run.paseo_workspace_id).toBeTruthy();
    const args = { taskId, expectedRunId: run.id, reason: "Vendor shipped it" };
    let result: unknown;
    if (transport === "REST") {
      const closed = await agentJson(desk, admin, "POST", `/api/agent/v1/tasks/${taskId}/close`, args);
      expect(closed.status).toBe(200);
      result = await closed.json();
    } else {
      const closed = await rpc(desk, admin, 1, "tools/call", { name: "close_task", arguments: args });
      expect(toolStatus(closed.body)).toBe(200);
      result = JSON.parse(closed.body.result!.content![0]!.text!);
    }
    expect(result).toMatchObject({ task: { status: "closed", workflowState: "closed" }, remoteNotice: {
      remoteStopped: false, workspaceArchiveOnClose: true,
    } });
    await desk.bridge.drain();
    expect(session.archivedWorkspaces).toEqual([run.paseo_workspace_id]);
    expect(session.archivedAgents).toEqual([]);
    expect(desk.store.collaboration.listActivity(taskId)).toContainEqual(expect.objectContaining({ kind: "paseo_workspace_archived" }));
  });

  it("keeps existing artifacts read-only through human and agent REST and MCP after closure", async () => {
    const desk = await boot(new FakeSession());
    const auth = await login(desk.app, desk.passphrase);
    const project = await makeProject(desk, auth, "Closure history", await connect(desk, auth));
    const taskId = await makeTask(desk, auth, project, "Keep the original outcome", null);
    const admin = await issueToken(desk, auth, "Closure admin");
    const humanPath = `/api/tasks/${taskId}`;
    const agentPath = `/api/agent/v1/tasks/${taskId}`;
    const original = { label: "Original result", href: "https://example.com/original" };
    expect((await humanJson(desk, auth, "POST", `${humanPath}/artifacts`, original)).status).toBe(201);
    expect((await humanJson(desk, auth, "POST", `${humanPath}/close`, { reason: "Vendor shipped it" })).status).toBe(200);
    const history = desk.store.collaboration.listActivity(taskId);
    const late = { label: "Late result", href: "https://example.com/late" };
    const file = new FormData();
    file.append("file", new File(["late"], "late.txt", { type: "text/plain" }));
    const upload = await desk.app.request(`http://localhost${agentPath}/attachments`, {
      method: "POST",
      headers: { authorization: `Bearer ${admin}` },
      body: file,
    });
    for (const result of [upload, await humanJson(desk, auth, "POST", `${humanPath}/artifacts`, late),
      await agentJson(desk, admin, "POST", `${agentPath}/artifacts`, late)]) {
      expect.soft(result.status).toBe(409);
      expect.soft(await result.json()).toMatchObject({ error: { code: "task_closed" } });
    }
    const mcp = await rpc(desk, admin, 1, "tools/call", { name: "add_artifact", arguments: { taskId, ...late } });
    expect.soft(toolStatus(mcp.body)).toBe(409);
    expect.soft(desk.store.collaboration.listArtifacts(taskId)).toEqual([expect.objectContaining(original)]);
    expect.soft(desk.store.collaboration.listAttachments(taskId)).toEqual([]);
    expect(desk.store.collaboration.listActivity(taskId)).toEqual(history);
  });

  it.each(["human REST", "admin REST", "admin MCP"] as const)("does not redo a failed later stage via %s start", async (entry) => {
    const session = new FakeSession();
    session.holdWaits = true;
    const desk = await boot(session);
    const auth = await login(desk.app, desk.passphrase);
    const project = await makeProject(desk, auth, "流程", await connect(desk, auth));
    const template = await makeTemplate(desk, auth, [stage("规划", "agent", 0), stage("开发", "agent", 1)]);
    const taskId = await makeTask(desk, auth, project, "后续阶段启动失败", template);
    const admin = await issueToken(desk, auth, "调用方");
    expect((await humanJson(desk, auth, "POST", `/api/tasks/${taskId}/start`, {})).status).toBe(200);
    const firstId = desk.store.tasks.getTask(taskId)!.current_run_id!;
    session.failCreate = new Error("第二阶段被 Paseo 拒绝");
    await desk.engine.deliverStage(taskId, firstId, { kind: "agent", name: "Agent", stageRunId: firstId }, { summary: "规划完成" });
    await desk.bridge.drain();
    session.failCreate = null;
    const failed = desk.store.tasks.getTask(taskId)!;
    expect(failed.workflow_state).toBe("failed");
    const before = desk.store.runs.listStageRuns(taskId);
    expect(before.map(({ status, attempt }) => [status, attempt])).toEqual([["delivered", 1], ["error", 1]]);

    if (entry === "admin MCP") {
      const start = await rpc(desk, admin, 7, "tools/call", { name: "start_workflow", arguments: { taskId } });
      expect(toolStatus(start.body)).toBe(409);
    } else {
      const start = entry === "human REST"
        ? await desk.app.request(`http://localhost/api/tasks/${taskId}/start`, authed(auth, { method: "POST", headers: { "x-folio-language": "en" }, body: "{}" }))
        : await agentJson(desk, admin, "POST", `/api/agent/v1/tasks/${taskId}/start`, {});
      expect(start.status).toBe(409);
      expect(await start.json()).toMatchObject({ error: {
        code: "send_back_required",
        message: "Send the failed stage back to redo it.",
      } });
    }
    expect(desk.store.tasks.getTask(taskId)).toEqual(failed);
    expect(desk.store.runs.listStageRuns(taskId)).toEqual(before);
    expect(desk.store.collaboration.listComments(taskId)).toEqual([]);
    expect(session.creates).toHaveLength(1);

    const redo = await humanJson(desk, auth, "POST", `/api/tasks/${taskId}/stages/${failed.current_stage_id}/reject`, {
      reason: "已修复启动条件", expectedRunId: failed.current_run_id,
    });
    expect(redo.status).toBe(200);
    expect(desk.store.tasks.getTask(taskId)).toMatchObject({ workflow_state: "running", auto_reject_count: 1 });
    expect(desk.store.runs.listStageRuns(taskId).at(-1)).toMatchObject({ status: "running", attempt: 2, task_stage_id: failed.current_stage_id });
    expect(session.creates).toHaveLength(2);
  });

  it("allows resubmitting the first start request if it was not accepted, but not redoing its failed run via start", async () => {
    const session = new FakeSession();
    session.holdWaits = true;
    const desk = await boot(session);
    const auth = await login(desk.app, desk.passphrase);
    const project = await makeProject(desk, auth, "流程", await connect(desk, auth));
    const template = await makeTemplate(desk, auth, [stage("开发", "agent", 0)]);
    const taskId = await makeTask(desk, auth, project, "首次启动请求", template);
    const route = `/api/tasks/${taskId}/start`;

    expect((await humanJson(desk, { ...auth, csrf: "expired" }, "POST", route, {})).status).toBe(403);
    expect(desk.store.tasks.getTask(taskId)?.workflow_state).toBe("idle");
    expect(desk.store.runs.listStageRuns(taskId)).toEqual([]);
    session.failCreate = new Error("首次运行被 Paseo 拒绝");
    expect((await humanJson(desk, auth, "POST", route, {})).status).toBe(200);
    session.failCreate = null;
    expect(desk.store.tasks.getTask(taskId)?.workflow_state).toBe("failed");
    expect(desk.store.runs.listStageRuns(taskId)).toMatchObject([{ status: "error", attempt: 1 }]);
    expect((await humanJson(desk, auth, "POST", route, {})).status).toBe(409);
    expect(desk.store.runs.listStageRuns(taskId)).toMatchObject([{ status: "error", attempt: 1 }]);
    expect(session.creates).toEqual([]);
  });

  it("removes the stage retry endpoints and tool for all token scopes without touching the current run", async () => {
    const session = new FakeSession();
    session.holdWaits = true;
    const desk = await boot(session);
    const auth = await login(desk.app, desk.passphrase);
    const project = await makeProject(desk, auth, "流程", await connect(desk, auth));
    const template = await makeTemplate(desk, auth, [stage("开发", "agent", 0)]);
    const taskId = await makeTask(desk, auth, project, "不能阶段重试", template);
    expect((await humanJson(desk, auth, "POST", `/api/tasks/${taskId}/start`, {})).status).toBe(200);
    const run = desk.store.tasks.getTask(taskId)!.current_run_id!;
    const stageToken = session.creates[0]!.options.env!.FOLIO_TOKEN!;
    const admin = await issueToken(desk, auth, "admin");

    const human = await humanJson(desk, auth, "POST", `/api/tasks/${taskId}/retry`, {});
    const management = await agentJson(desk, admin, "POST", `/api/agent/v1/tasks/${taskId}/retry`, {});
    expect([human.status, management.status]).toEqual([404, 404]);
    expect(toolNames((await rpc(desk, admin, 1, "tools/list", {})).body)).not.toContain("retry_stage");
    expect(tools.map((tool) => tool.name)).not.toContain("retry_stage");
    for (const token of [admin, stageToken]) {
      const result = await rpc(desk, token, 2, "tools/call", { name: "retry_stage", arguments: { taskId } });
      expect(result).toMatchObject({ status: 200, body: { error: { code: -32602, message: "Unknown tool: retry_stage" } } });
    }
    expect(desk.store.tasks.getTask(taskId)).toMatchObject({ current_run_id: run, workflow_state: "running", auto_reject_count: 0 });
    expect(desk.store.runs.getStageRun(run)?.status).toBe("running");
    expect(desk.store.auth.activeRunTokens(run)).toHaveLength(1);
    expect(session.creates).toHaveLength(1);
  });

  it("lets a run token finish its stage over MCP and then revokes that token", async () => {
    const session = new FakeSession();
    session.holdWaits = true;
    const desk = await boot(session);
    const auth = await login(desk.app, desk.passphrase);
    const connectionId = await connect(desk, auth);
    const project = await makeProject(desk, auth, "主项目", connectionId);
    const otherProject = await makeProject(desk, auth, "别的项目", connectionId);
    const templateId = await makeTemplate(desk, auth, [
      stage("开发实现", "agent", 0),
      stage("人工验收", "human_only", 1),
    ]);
    const linked = await makeTask(desk, auth, otherProject, "关联文档", null);
    const stranger = await makeTask(desk, auth, otherProject, "未关联", null);
    const taskId = await makeTask(desk, auth, project, "做功能", templateId);
    expect((await humanJson(desk, auth, "POST", `/api/tasks/${taskId}/links`, { targetTaskId: linked, relation: "relates_to" })).status).toBe(201);
    expect((await humanJson(desk, auth, "POST", `/api/tasks/${taskId}/start`, {})).status).toBe(200);
    const token = session.creates[0]?.options.env?.FOLIO_TOKEN ?? "";
    expect(token).toMatch(/^folio_run_/);
    const runId = session.creates[0]?.options.env?.FOLIO_STAGE_RUN_ID ?? "";
    const firstRead = await rpc(desk, token, 20, "tools/call", { name: "get_task_context", arguments: { mode: "stage" } });
    expect(toolJson(firstRead.body)).toMatchObject({ links: [{ peer: { id: linked, projectName: "别的项目" } }], readMore: { linkedTask: expect.stringMatching(/get_linked_task.*source taskId.*peer ID as linkedTaskId/) } });

    const cookieOnly = await desk.app.request(`http://localhost/api/agent/v1/tasks/${taskId}/context`, authed(auth));
    expect(cookieOnly.status).toBe(401);

    const init = await rpc(desk, token, 1, "initialize", { protocolVersion: "2024-11-05", capabilities: {} });
    expect(init.status).toBe(200);
    expect(init.body.result).toMatchObject({ capabilities: { tools: {} }, serverInfo: { name: "folio" } });

    const listed = await rpc(desk, token, 2, "tools/list", {});
    const names = toolNames(listed.body);
    expect(names).toEqual(STAGE_TOOLS);
    for (const adminTool of ADMIN_TOOLS) expect(names).not.toContain(adminTool);
    for (const dispatchTool of DISPATCH_TOOLS) expect(names).not.toContain(dispatchTool);

    const context = await rpc(desk, token, 3, "tools/call", { name: "get_task_context", arguments: {} });
    const packed = toolJson(context.body);
    expect(packed.task?.id).toBe(taskId);
    expect(packed.stages).toHaveLength(2);
    const firstLink = packed.links?.[0];
    expect(firstLink?.peer?.id).toBe(linked);
    expect(firstLink?.latestDelivery ?? null).toBeNull();
    expect(firstLink?.peerAttachments).toEqual([]);

    const linkedView = await rpc(desk, token, 4, "tools/call", {
      name: "get_linked_task",
      arguments: { linkedTaskId: linked },
    });
    expect(toolJson(linkedView.body).task?.id).toBe(linked);

    const deniedLink = await rpc(desk, token, 5, "tools/call", {
      name: "get_linked_task",
      arguments: { linkedTaskId: stranger },
    });
    expect(toolStatus(deniedLink.body)).toBe(403);

    const otherTask = await rpc(desk, token, 6, "tools/call", {
      name: "get_task_context",
      arguments: { taskId: stranger },
    });
    expect(toolStatus(otherTask.body)).toBe(403);

    const comment = await rpc(desk, token, 7, "tools/call", {
      name: "add_comment",
      arguments: { body: "口径已写" },
    });
    const commentBody = toolJson(comment.body).comment;
    expect(commentBody?.body).toBe("口径已写");
    expect(commentBody?.stageRunId).toBe(runId);

    const textUpload = await uploadAgentFile(desk, token, taskId, "notes.txt", "hello folio", "text/plain");
    expect(textUpload.status).toBe(201);
    const textAttId = ((await textUpload.json()) as { attachment: { id: string } }).attachment.id;
    expect(textAttId).toBeTruthy();
    const textDown = await desk.app.request(`http://localhost/api/agent/v1/tasks/${taskId}/attachments/${textAttId}?inline=1`, {
      headers: { authorization: `Bearer ${token}` },
    });
    expect(textDown.status).toBe(200);
    expect(textDown.headers.get("x-content-type-options")).toBe("nosniff");
    const disposition = textDown.headers.get("content-disposition") ?? "";
    expect(disposition).toContain('filename="notes.txt"');
    expect(disposition).toContain("filename*=UTF-8''notes.txt");
    expect(await textDown.text()).toBe("hello folio");

    const htmlUpload = await uploadAgentFile(desk, token, taskId, "page.html", "<b>x</b>", "text/html");
    expect(htmlUpload.status).toBe(201);
    const htmlAttId = ((await htmlUpload.json()) as { attachment: { id: string } }).attachment.id;
    expect(htmlAttId).toBeTruthy();
    const htmlDown = await desk.app.request(`http://localhost/api/agent/v1/tasks/${taskId}/attachments/${htmlAttId}?inline=1`, {
      headers: { authorization: `Bearer ${token}` },
    });
    expect(htmlDown.headers.get("content-disposition") ?? "").toMatch(/^attachment\b/);

    const bytes = Buffer.from("png-bytes");
    const pngUpload = await uploadAgentFile(desk, token, taskId, "shot.png", bytes, "image/png");
    expect(pngUpload.status).toBe(201);
    const pngBody = ((await pngUpload.json()) as { attachment: { filename: string; taskId: string; mimeType: string } }).attachment;
    expect(pngBody.filename).toBe("shot.png");
    expect(pngBody.taskId).toBe(taskId);
    expect(pngBody.mimeType).toBe("image/png");
    expect(pngBody).not.toHaveProperty("task_id");
    expect(pngBody).not.toHaveProperty("storage_key");

    const form = new FormData();
    form.set("file", new File([new TextEncoder().encode("streamed")], "stream.txt", { type: "text/plain" }));
    const multipart = await desk.app.request(`http://localhost/api/agent/v1/tasks/${taskId}/attachments`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}` },
      body: form,
    });
    expect(multipart.status).toBe(201);

    const tooBig = Buffer.alloc(MAX_ATTACHMENT_BYTES + 1, 7);
    const oversized = await uploadAgentFile(desk, token, taskId, "big.bin", tooBig, "application/octet-stream");
    expect(oversized.status).toBe(413);
    const oversizedBody = (await oversized.json()) as { error?: { code?: string; message?: string } };
    expect(oversizedBody.error?.code).toBe("too_large");
    expect(oversizedBody.error?.message).toContain("25MB");

    const beforeJson = desk.store.collaboration.listAttachments(taskId).length;
    const jsonUpload = await agentJson(desk, token, "POST", `/api/agent/v1/tasks/${taskId}/attachments`, {
      filename: "notes.txt",
      contentText: "nope",
    });
    expect(jsonUpload.status).toBe(400);
    expect(((await jsonUpload.json()) as { error: { code: string; message: string } }).error.code).toBe("bad_file");
    expect(((await desk.store.collaboration.listAttachments(taskId))).length).toBe(beforeJson);
    const missingTool = await rpc(desk, token, 11, "tools/call", {
      name: "upload_attachment",
      arguments: { filename: "notes.txt", contentText: "hello folio" },
    });
    expect(missingTool.body.error?.code).toBe(-32602);
    expect(missingTool.body.error?.message).toContain("upload_attachment");
    expect(desk.store.collaboration.listAttachments(taskId)).toHaveLength(beforeJson);

    const managed = await rpc(desk, token, 12, "tools/call", {
      name: "create_project",
      arguments: { name: "不该建成" },
    });
    expect(toolFailed(managed.body)).toBe(true);
    expect(desk.store.tasks.listProjects().some((projectRow) => projectRow.name === "不该建成")).toBe(false);

    const delivered = await rpc(desk, token, 13, "tools/call", {
      name: "deliver_stage",
      arguments: { summary: "开发完成" },
    });
    expect(toolFailed(delivered.body)).toBe(false);
    const after = await load(desk, auth, taskId);
    expect(after.stages.map((item) => item.status)).toEqual(["delivered", "active"]);
    expect(after.task.workflowState).toBe("waiting_human");

    const again = await rpc(desk, token, 14, "tools/call", { name: "get_task_context", arguments: {} });
    expect(again.status).toBe(401);
  }, 30_000);

  it("refuses run-token delivery of a human stage and refuses management tools", async () => {
    const session = new FakeSession();
    session.holdWaits = true;
    const desk = await boot(session);
    const auth = await login(desk.app, desk.passphrase);
    const connectionId = await connect(desk, auth);
    const project = await makeProject(desk, auth, "人工", connectionId);
    const templateId = await makeTemplate(desk, auth, [stage("人工验收", "human_only", 0)]);
    const taskId = await makeTask(desk, auth, project, "等人", templateId);
    expect((await humanJson(desk, auth, "POST", `/api/tasks/${taskId}/start`, {})).status).toBe(200);
    const detail = await load(desk, auth, taskId);
    const secret = `folio_run_${"h".repeat(24)}`;
    desk.store.auth.insertRunToken({
      id: "rtok_human_test",
      stage_run_id: detail.runs[0]!.id,
      task_id: taskId,
      token_hash: hashToken(secret),
      actor_name: "人工验收 #1",
      created_at: new Date().toISOString(),
      revoked_at: null,
    });
    const denied = await desk.app.request(`http://localhost/api/agent/v1/tasks/${taskId}/deliver`, {
      method: "POST",
      headers: { authorization: `Bearer ${secret}`, "content-type": "application/json" },
      body: JSON.stringify({ summary: "代点验收" }),
    });
    expect(denied.status).toBe(403);
    const still = await desk.app.request(`http://localhost/api/agent/v1/tasks/${taskId}/context`, {
      headers: { authorization: `Bearer ${secret}` },
    });
    expect(still.status).toBe(200);
    const create = await rpc(desk, secret, 1, "tools/call", { name: "create_project", arguments: { name: "越权" } });
    expect(toolFailed(create.body)).toBe(true);
    expect(desk.store.tasks.listProjects().some((projectRow) => projectRow.name === "越权")).toBe(false);
  });

  it("gives admin tokens the management surface without secrets, and authorizes human stages", async () => {
    const session = new FakeSession();
    session.holdWaits = true;
    session.catalog = {
      providers: [{ id: "omp", label: "omp", enabled: true, status: "ready", modes: [], models: [] }],
      workspaces: [{ id: "ws_1", cwd: "/work/app", title: "主仓" }],
    };
    const desk = await boot(session);
    const auth = await login(desk.app, desk.passphrase);
    const badScope = await humanJson(desk, auth, "POST", "/api/tokens", { name: "坏范围", scope: "root" });
    expect(badScope.status).toBe(400);
    const workerFlag = await humanJson(desk, auth, "POST", "/api/tokens", {
      name: "工人越权",
      scope: "task_worker",
      canApproveHumanStages: true,
    });
    expect(workerFlag.status).toBe(400);
    const plain = await humanJson(desk, auth, "POST", "/api/tokens", { name: "可代审客户端" });
    expect(plain.status).toBe(201);
    const plainBody = (await plain.json()) as { secret: string; token: { scope: string; canApproveHumanStages: boolean } };
    expect(plainBody.token.scope).toBe("admin");
    expect(plainBody.token.canApproveHumanStages).toBe(true);

    const client = plainBody.secret;
    const connection = await humanJson(desk, auth, "POST", "/api/connections", {
      name: "本机",
      url: "ws://127.0.0.1:6767/ws",
      password: "super-secret-daemon",
    });
    expect(connection.status).toBe(201);
    const connectionId = ((await connection.json()) as { connection: { id: string } }).connection.id;
    expect((await humanJson(desk, auth, "POST", `/api/connections/${connectionId}/watch`, {})).status).toBe(200);

    const createdProject = await agentJson(desk, client, "POST", "/api/agent/v1/projects", {
      name: "代理项目",
      defaultConnectionId: connectionId,
      defaultCwd: "/work/app",
    });
    expect(createdProject.status).toBe(201);
    const createdProjectBody = (await createdProject.json()) as { project: { id: string } };
    const projectId = createdProjectBody.project.id;
    expect(createdProjectBody.project).not.toHaveProperty("maxConcurrency");

    const seeded = await agentJson(desk, client, "POST", "/api/agent/v1/templates/seed-defaults", {});
    expect([200, 201]).toContain(seeded.status);
    const template = await agentJson(desk, client, "POST", "/api/agent/v1/templates", {
      name: "代理模板",
      stages: [stage("开发", "agent", 0), stage("人工验收", "human_only", 1)],
    });
    expect(template.status).toBe(201);
    const templateId = ((await template.json()) as { template: { id: string } }).template.id;
    const task = await agentJson(desk, client, "POST", "/api/agent/v1/tasks", {
      projectId,
      title: "代理任务",
      templateId,
      description: "做完",
    });
    expect(task.status).toBe(201);
    const taskId = ((await task.json()) as { task: { id: string } }).task.id;
    expect((await agentJson(desk, client, "POST", `/api/agent/v1/tasks/${taskId}/start`, {})).status).toBe(200);
    const detail = await load(desk, auth, taskId);
    await desk.engine.deliverStage(
      taskId,
      detail.runs[0]!.id,
      { kind: "agent", name: "开发 #1", stageRunId: detail.runs[0]!.id },
      { summary: "开发完成" },
    );
    const humanStage = (await load(desk, auth, taskId)).stages[1]!.id;
    const humanRun = desk.store.tasks.getTask(taskId)?.current_run_id;
    const blocked = await agentJson(desk, bindRunToken(desk.store, humanRun!), "POST", `/api/agent/v1/tasks/${taskId}/stages/${humanStage}/approve`, { summary: "代点", expectedRunId: humanRun });
    expect(blocked.status).toBe(403);
    const approved = await agentJson(desk, client, "POST", `/api/agent/v1/tasks/${taskId}/stages/${humanStage}/approve`, { summary: "代点通过", expectedRunId: humanRun });
    expect(approved.status).toBe(200);
    expect((await load(desk, auth, taskId)).task.status).toBe("done");

    const inbox = await agentJson(desk, client, "GET", "/api/agent/v1/inbox");
    expect(inbox.status).toBe(200);
    const connections = await agentJson(desk, client, "GET", "/api/agent/v1/connections");
    const connectionText = JSON.stringify(await connections.json());
    expect(connectionText).not.toContain("super-secret-daemon");
    expect(connectionText).toContain("hasPassword");
    const catalog = await agentJson(desk, client, "GET", `/api/agent/v1/connections/${connectionId}/catalog`);
    expect(catalog.status).toBe(200);
    expect(JSON.stringify(await catalog.json())).not.toContain("super-secret-daemon");

    const source = await agentJson(desk, client, "POST", "/api/agent/v1/event-sources", {
      name: "聊天",
      sourceType: "chat_digest",
      webhookSecret: "hook-secret-once",
    });
    expect(source.status).toBe(201);
    const sourceBody = (await source.json()) as { webhookSecret?: string; source: { id: string; hasWebhookSecret: boolean } };
    expect(sourceBody.webhookSecret).toBeUndefined();
    expect(JSON.stringify(sourceBody)).not.toContain("hook-secret-once");
    expect(desk.secrets.getEventSecret(sourceBody.source.id)).toBe("hook-secret-once");
    expect(sourceBody.source.hasWebhookSecret).toBe(true);
    const listedSources = JSON.stringify(await (await agentJson(desk, client, "GET", "/api/agent/v1/event-sources")).json());
    expect(listedSources).not.toContain("hook-secret-once");
    expect(listedSources).toContain("hasWebhookSecret");

    const listedTools = await rpc(desk, client, 1, "tools/list", {});
    const names = toolNames(listedTools.body);
    expect(STAGE_TOOLS.every((name) => names.includes(name))).toBe(true);
    expect(ADMIN_TOOLS.every((name) => names.includes(name))).toBe(true);
  });

  it("keeps run tokens off admin routes and limits them to their own task", async () => {
    const desk = await boot(new FakeSession());
    const auth = await login(desk.app, desk.passphrase);
    const projectId = await makeProject(desk, auth, "单阶段边界", await connect(desk, auth));
    const otherId = await makeTask(desk, auth, projectId, "其他任务", null);
    const templateId = await makeTemplate(desk, auth, [stage("人工", "human_only", 0)]);
    const taskId = await makeTask(desk, auth, projectId, "自己的任务", templateId);
    expect((await humanJson(desk, auth, "POST", `/api/tasks/${taskId}/start`, {})).status).toBe(200);
    const token = bindRunToken(desk.store, desk.store.tasks.getTask(taskId)!.current_run_id!);
    expect((await agentJson(desk, token, "GET", `/api/agent/v1/tasks/${otherId}/context`)).status).toBe(403);
    const progress = await agentJson(desk, token, "POST", `/api/agent/v1/tasks/${taskId}/progress`, { note: "还在写" });
    expect(progress.status).toBe(200);
    expect((await agentJson(desk, token, "POST", "/api/agent/v1/projects", { name: "不该有" })).status).toBe(403);
    expect((await agentJson(desk, token, "GET", "/api/agent/v1/inbox")).status).toBe(403);
    expect((await agentJson(desk, token, "GET", "/api/agent/v1/templates")).status).toBe(403);
    expect((await agentJson(desk, token, "POST", "/api/agent/v1/events/ingest", { title: "x" })).status).toBe(403);
    const mine = (await (await agentJson(desk, token, "GET", "/api/agent/v1/tasks")).json()) as { tasks: Array<{ id: string }> };
    expect(mine.tasks.map((item) => item.id)).toEqual([taskId]);
  });

  it("publishes MCP schemas, trims second-hop links, and bounds JSON bodies", async () => {
    const session = new FakeSession();
    session.holdWaits = true;
    const desk = await boot(session);
    const auth = await login(desk.app, desk.passphrase);
    const connectionId = await connect(desk, auth);
    const project = await makeProject(desk, auth, "关联", connectionId);
    const other = await makeProject(desk, auth, "文档", connectionId);
    const templateId = await makeTemplate(desk, auth, [stage("开发", "agent", 0)]);
    const taskA = await makeTask(desk, auth, project, "A", templateId);
    const taskB = await makeTask(desk, auth, other, "B 可见", null);
    const taskC = await makeTask(desk, auth, other, "C 不可见", null);
    expect((await humanJson(desk, auth, "POST", `/api/tasks/${taskA}/links`, { targetTaskId: taskB, relation: "relates_to" })).status).toBe(201);
    expect((await humanJson(desk, auth, "POST", `/api/tasks/${taskB}/links`, { targetTaskId: taskC, relation: "relates_to" })).status).toBe(201);
    expect((await humanJson(desk, auth, "POST", `/api/tasks/${taskA}/start`, {})).status).toBe(200);
    const token = session.creates[0]?.options.env?.FOLIO_TOKEN ?? "";
    const admin = await issueToken(desk, auth, "管家");

    expect((await desk.app.request("http://localhost/api/agent/v1/mcp")).status).toBe(405);
    const modern = await rpc(desk, token, 1, "initialize", { protocolVersion: "2025-03-26" });
    expect(modern.body.result).toMatchObject({ protocolVersion: "2025-03-26" });
    const legacy = await rpc(desk, token, 2, "initialize", { protocolVersion: "2024-11-05" });
    expect(legacy.body.result).toMatchObject({ protocolVersion: "2024-11-05" });
    const unknown = await rpc(desk, token, 3, "initialize", { protocolVersion: "1999-01-01" });
    expect(unknown.body.result).toMatchObject({ protocolVersion: "2025-03-26" });
    const note = await desk.app.request("http://localhost/api/agent/v1/mcp", {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }),
    });
    expect(note.status).toBe(202);
    expect(await note.text()).toBe("");

    const listed = await rpc(desk, admin, 4, "tools/list", {});
    const tools = listed.body.result?.tools ?? [];
    expect(tools.map((tool) => tool.name)).toEqual([...STAGE_TOOLS, "spawn_child_tasks", "get_setup_context", "list_setup_history", "read_setup_history_session", "submit_setup_proposal", ...DISPATCH_TOOLS, "subscribe_task", "list_task_subscriptions", "unsubscribe_task", ...ADMIN_TOOLS]);
    const required: Record<string, string[]> = {
      get_linked_task: ["linkedTaskId"],
      add_comment: ["body"],
      add_artifact: ["label", "href"],
      add_evidence: ["taskId", "kind", "title"],
      create_project: ["name"],
      update_scheduling_settings: ["schedulingPolicy", "version"],
      create_template: ["name", "stages"],
      create_task: ["title"],
      update_task: ["taskId"],
      approve_stage: ["taskId", "stageId"],
      reject_stage: ["taskId", "stageId", "reason"],
      reset_reject_count: ["taskId"],
      link_tasks: ["taskId", "targetTaskId", "relation"],
      unlink_tasks: ["taskId", "linkId"],
      ingest_external_event: ["externalKey", "eventType", "title"],
    };
    for (const tool of tools) {
      expect(tool.inputSchema?.type).toBe("object");
      expect(tool.inputSchema?.properties).toBeTruthy();
      const need = required[tool.name];
      if (need) expect(tool.inputSchema?.required).toEqual(expect.arrayContaining(need));
    }

    const uploaded = await uploadAgentFile(desk, admin, taskB, "b.txt", "from-b", "text/plain");
    expect(uploaded.status).toBe(201);
    const attId = ((await uploaded.json()) as { attachment: { id: string; taskId: string } }).attachment.id;
    const view = await rpc(desk, token, 5, "tools/call", { name: "get_linked_task", arguments: { linkedTaskId: taskB } });
    const packed = JSON.stringify(toolJson(view.body));
    expect(packed).toContain(taskB);
    expect(packed).not.toContain(taskC);
    expect(packed).not.toContain("C 不可见");
    const download = await desk.app.request(`http://localhost/api/agent/v1/tasks/${taskA}/linked/${taskB}/attachments/${attId}`, {
      headers: { authorization: `Bearer ${token}` },
    });
    expect(download.status).toBe(200);
    expect(download.headers.get("x-content-type-options")).toBe("nosniff");
    expect(await download.text()).toBe("from-b");
    const denied = await desk.app.request(`http://localhost/api/agent/v1/tasks/${taskA}/linked/${taskC}/attachments/${attId}`, {
      headers: { authorization: `Bearer ${token}` },
    });
    expect(denied.status).toBe(403);

    const max = 1024 * 1024;
    const ping = JSON.stringify({ jsonrpc: "2.0", id: 9, method: "ping" });
    const exact = `${ping}${" ".repeat(max - Buffer.byteLength(ping))}`;
    const exactRes = await desk.app.request("http://localhost/api/agent/v1/mcp", {
      method: "POST",
      headers: { authorization: `Bearer ${admin}`, "content-type": "application/json" },
      body: exact,
    });
    expect(exactRes.status).toBe(200);
    let pulled = 0;
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (pulled > max + 64 * 1024) {
          controller.close();
          return;
        }
        const chunk = new Uint8Array(64 * 1024);
        pulled += chunk.byteLength;
        controller.enqueue(chunk);
      },
    });
    const over = await desk.app.request(new Request("http://localhost/api/agent/v1/mcp", {
      method: "POST",
      headers: { authorization: `Bearer ${admin}`, "content-type": "application/json" },
      body: stream,
      duplex: "half",
    } as RequestInit));
    expect(over.status).toBe(413);
    expect(pulled).toBeLessThanOrEqual(max + 64 * 1024);
  }, 30_000);

  it("exposes stage schemas and updates a project through projectId", async () => {
    const session = new FakeSession();
    session.holdWaits = true;
    const desk = await boot(session);
    const auth = await login(desk.app, desk.passphrase);
    const connectionId = await connect(desk, auth);
    const project = await makeProject(desk, auth, "原名", connectionId);
    const templateId = await makeTemplate(desk, auth, [stage("开发", "agent", 0)]);
    const taskId = await makeTask(desk, auth, project, "上下文", templateId);
    expect((await humanJson(desk, auth, "POST", `/api/tasks/${taskId}/start`, {})).status).toBe(200);
    const token = session.creates[0]?.options.env?.FOLIO_TOKEN ?? "";
    const admin = await issueToken(desk, auth, "管家");
    const runList = await rpc(desk, token, 1, "tools/list", {});
    const context = runList.body.result?.tools?.find((tool) => tool.name === "get_task_context");
    expect(context?.inputSchema?.required ?? []).not.toContain("taskId");
    const omitted = await rpc(desk, token, 2, "tools/call", { name: "get_task_context", arguments: {} });
    expect(toolFailed(omitted.body)).toBe(false);
    expect(JSON.stringify(toolJson(omitted.body))).toContain(taskId);
    const adminList = await rpc(desk, admin, 3, "tools/list", {});
    const tools = adminList.body.result?.tools ?? [];
    for (const name of ["create_template", "update_template"]) {
      const schema = tools.find((tool) => tool.name === name)?.inputSchema;
      expect(schema).toMatchObject({ type: "object", properties: { reuseStageAgent: { type: "boolean" } } });
      for (const key of ["oneOf", "anyOf", "allOf", "not"]) expect(schema).not.toHaveProperty(key);
    }
    const stages = (tools.find((tool) => tool.name === "create_template")?.inputSchema?.properties as {
      stages?: { items?: { properties?: Record<string, unknown> } };
    } | undefined)?.stages;
    for (const key of ["name", "kind", "promptTemplate", "provider", "modelCandidates", "isolateWorkspace", "autoAdvance", "delaySeconds", "waitUntil", "waitUntilTime", "waitTimezone"]) {
      expect(stages?.items?.properties?.[key]).toBeTruthy();
    }
    const update = tools.find((tool) => tool.name === "update_project");
    const props = update?.inputSchema?.properties as Record<string, unknown> | undefined;
    for (const key of ["id", "projectId", "name", "summary", "defaultTemplateId", "defaultConnectionId", "defaultCwd"]) {
      expect(props?.[key]).toBeTruthy();
    }
    expect(props?.maxConcurrency).toBeUndefined();
    const renamed = await rpc(desk, admin, 4, "tools/call", { name: "update_project", arguments: { projectId: project, name: "改完的项目" } });
    expect(toolFailed(renamed.body)).toBe(false);
    expect(JSON.stringify(toolJson(renamed.body))).toContain("改完的项目");
    expect(tools.find((tool) => tool.name === "get_task_context")?.inputSchema?.required).toContain("taskId");
    expect(tools.find((tool) => tool.name === "update_task")?.inputSchema?.properties).toMatchObject({
      acceptanceCriteria: expect.anything(),
      ownerName: expect.anything(),
    });
  });

  it("supports unbound preferences and start overrides on both admin transports, but not via stage tokens", async () => {
    const desk = await boot(new FakeSession());
    const auth = await login(desk.app, desk.passphrase);
    const projectId = await makeProject(desk, auth, "模板偏好", await connect(desk, auth));
    const first = await makeTemplate(desk, auth, [stage("原模板", "human_only", 0)]);
    const second = await makeTemplate(desk, auth, [stage("新模板", "human_only", 0)]);
    const admin = await issueToken(desk, auth, "模板管理员");
    expect((await humanJson(desk, auth, "PATCH", `/api/projects/${projectId}`, { defaultTemplateId: first })).ok).toBe(true);

    const rest = await agentJson(desk, admin, "POST", "/api/agent/v1/tasks", { projectId, title: "REST 未绑定" });
    expect(rest.status).toBe(201);
    const restBody = await rest.json() as { task: { id: string; templateId: string | null }; started: boolean };
    const restId = restBody.task.id;
    expect(restBody).toMatchObject({ task: { templateId: null }, started: false });
    expect(desk.store.workflow.listTaskStages(restId)).toEqual([]);
    const preference = await agentJson(desk, admin, "PATCH", `/api/agent/v1/tasks/${restId}`, { templateId: first });
    expect(await preference.json()).toMatchObject({ task: { templateId: first } });
    const restStart = await agentJson(desk, admin, "POST", `/api/agent/v1/tasks/${restId}/start`, { templateId: second });
    expect(await restStart.json()).toMatchObject({ task: { templateId: second, workflowState: "waiting_human" } });

    const call = (name: string, args: Record<string, unknown>, token = admin) =>
      rpc(desk, token, 1, "tools/call", { name, arguments: args });
    const payload = (response: { body: RpcBody }) => JSON.parse(response.body.result?.content?.[0]?.text ?? "{}");
    const mcp = payload(await call("create_task", { projectId, title: "MCP 未绑定", templateId: first }));
    expect(mcp).toMatchObject({ task: { templateId: first }, started: false });
    const taskId: string = mcp.task.id;
    expect(desk.store.workflow.listTaskStages(taskId)).toEqual([]);
    expect(payload(await call("update_task", { taskId, templateId: null }))).toMatchObject({ task: { templateId: null } });
    expect(payload(await call("start_workflow", { taskId, templateId: second }))).toMatchObject({ task: { templateId: second, workflowState: "waiting_human" } });
    expect(desk.store.workflow.listTaskStages(taskId)[0]?.name).toBe("新模板");
    expect(toolStatus((await call("update_task", { taskId, templateId: first })).body)).toBe(409);

    const token = bindRunToken(desk.store, desk.store.tasks.getTask(taskId)!.current_run_id!);
    expect((await agentJson(desk, token, "PATCH", `/api/agent/v1/tasks/${taskId}`, { templateId: first })).status).toBe(403);
    expect((await agentJson(desk, token, "POST", `/api/agent/v1/tasks/${taskId}/start`, { templateId: first })).status).toBe(403);
    expect(toolStatus((await call("update_task", { taskId, templateId: first }, token)).body)).toBe(403);
    expect(toolStatus((await call("start_workflow", { taskId, templateId: first }, token)).body)).toBe(403);
  });

  it("starts a templated task from create_task when autoStart is true and keeps other tasks unbound", async () => {
    const session = new FakeSession();
    session.holdWaits = true;
    const desk = await boot(session);
    const auth = await login(desk.app, desk.passphrase);
    const connectionId = await connect(desk, auth);
    const project = await makeProject(desk, auth, "定时项目", connectionId);
    const templateId = await makeTemplate(desk, auth, [stage("开发实现", "agent", 0)]);
    const admin = await issueToken(desk, auth, "管家");

    const started = await agentJson(desk, admin, "POST", "/api/agent/v1/tasks", {
      projectId: project,
      title: "自动开",
      acceptanceCriteria: "能跑完",
      nextAction: "先看日志",
      templateId,
      autoStart: true,
    });
    expect(started.status).toBe(201);
    const startedBody = await started.json() as { started: boolean; task: { acceptanceCriteria: string; nextAction: string; workflowState: string } };
    expect(startedBody.started).toBe(true);
    expect(startedBody.task.acceptanceCriteria).toBe("能跑完");
    expect(startedBody.task.nextAction).toBe("先看日志");
    expect(startedBody.task.workflowState).not.toBe("idle");

    const idle = await agentJson(desk, admin, "POST", "/api/agent/v1/tasks", {
      projectId: project,
      title: "先不启动",
      templateId,
    });
    expect(idle.status).toBe(201);
    const idleBody = await idle.json() as { started: boolean; task: { id: string; workflowState: string } };
    expect(idleBody.started).toBe(false);
    expect(idleBody.task.workflowState).toBe("idle");
    expect(desk.store.workflow.listTaskStages(idleBody.task.id)).toEqual([]);

    const bad = await agentJson(desk, admin, "POST", "/api/agent/v1/tasks", {
      projectId: project,
      title: "坏开关",
      autoStart: "yes",
    });
    expect(bad.status).toBe(400);

    const viaTool = await rpc(desk, admin, 70, "tools/call", {
      name: "create_task",
      arguments: {
        projectId: project,
        title: "工具启动",
        templateId,
        acceptanceCriteria: "工具验收",
        nextAction: "工具下一步",
        autoStart: true,
      },
    });
    expect(toolFailed(viaTool.body)).toBe(false);
    const packed = JSON.parse(viaTool.body.result?.content?.[0]?.text ?? "{}") as { started?: boolean; task?: { workflowState?: string; acceptanceCriteria?: string; nextAction?: string } };
    expect(packed.started).toBe(true);
    expect(packed.task?.workflowState).not.toBe("idle");
    expect(packed.task?.acceptanceCriteria).toBe("工具验收");
    expect(packed.task?.nextAction).toBe("工具下一步");
  });

  it("reports autoStart failures without dropping the created task", async () => {
    const session = new FakeSession();
    session.holdWaits = true;
    const desk = await boot(session);
    const auth = await login(desk.app, desk.passphrase);
    const offline = await humanJson(desk, auth, "POST", "/api/connections", { name: "离线", url: "ws://127.0.0.1:6767/ws" });
    expect(offline.status).toBe(201);
    const offlineId = ((await offline.json()) as { connection: { id: string } }).connection.id;
    const connectionId = await connect(desk, auth);
    const bare = await makeProject(desk, auth, "无模板", connectionId);
    const project = await makeProject(desk, auth, "有默认模板", connectionId);
    const templateId = await makeTemplate(desk, auth, [stage("开发实现", "agent", 0)]);
    expect((await humanJson(desk, auth, "PATCH", `/api/projects/${project}`, { defaultTemplateId: templateId })).status).toBe(200);
    const admin = await issueToken(desk, auth, "管家");

    const idle = await agentJson(desk, admin, "POST", "/api/agent/v1/tasks", {
      projectId: bare,
      title: "没有阶段",
      autoStart: true,
    });
    expect(idle.status).toBe(201);
    const idleBody = await idle.json() as { started: boolean; task: { id: string; workflowState: string } };
    expect(idleBody.started).toBe(false);
    expect(idleBody.task.workflowState).toBe("idle");
    expect(idleBody.task.id).toMatch(/^tsk_/);

    const inherited = await agentJson(desk, admin, "POST", "/api/agent/v1/tasks", {
      projectId: project,
      title: "继承模板",
      autoStart: true,
    });
    expect(inherited.status).toBe(201);
    const inheritedBody = await inherited.json() as { started: boolean; task: { workflowState: string } };
    expect(inheritedBody.started).toBe(true);
    expect(inheritedBody.task.workflowState).not.toBe("idle");
    expect(inheritedBody.task.workflowState).not.toBe("failed");

    const badTool = await rpc(desk, admin, 81, "tools/call", {
      name: "create_task",
      arguments: { projectId: bare, title: "坏开关", autoStart: "yes" },
    });
    expect(toolFailed(badTool.body)).toBe(true);
    expect(toolStatus(badTool.body)).toBe(400);

    const downProject = await humanJson(desk, auth, "POST", "/api/projects", {
      name: "离线项目",
      defaultConnectionId: offlineId,
      defaultCwd: "/work/app",
    });
    const downId = ((await downProject.json()) as { project: { id: string } }).project.id;
    const offlineCreates = session.creates.length;
    const offlineStart = await agentJson(desk, admin, "POST", "/api/agent/v1/tasks", {
      projectId: downId,
      title: "离线待恢复",
      templateId,
      autoStart: true,
    });
    expect(offlineStart.status).toBe(201);
    const offlineBody = await offlineStart.json() as { started: boolean; startError?: string; task: { id: string; workflowState: string } };
    expect(offlineBody.task.id).toMatch(/^tsk_/);
    // A create that was never sent parks the task for recovery instead of failing it: the token stays live and no agent is created.
    expect(offlineBody.started).toBe(true);
    expect(offlineBody.task.workflowState).toBe("blocked");
    expect(offlineBody.startError ?? "").toBe("");
    expect(session.creates).toHaveLength(offlineCreates);
    const offlineRun = desk.store.runs.getStageRun(desk.store.tasks.getTask(offlineBody.task.id)?.current_run_id ?? "");
    expect(offlineRun?.status).toBe("starting");
    expect(offlineRun?.paseo_unreachable_at ?? null).toBeTruthy();
    expect(desk.store.auth.activeRunTokens(offlineRun?.id ?? "")).toHaveLength(1);

    // A definitive remote rejection lands after the accepted autoStart returns and keeps the created task.
    session.failCreate = new Error("远端拒绝创建代理");
    const failed = await agentJson(desk, admin, "POST", "/api/agent/v1/tasks", {
      projectId: project,
      title: "启动失败",
      templateId,
      autoStart: true,
    });
    expect(failed.status).toBe(201);
    const failedBody = await failed.json() as { started: boolean; startError?: string; task: { id: string; workflowState: string } };
    expect(failedBody.task.id).toMatch(/^tsk_/);
    expect(failedBody.started).toBe(true);
    expect(failedBody.task.workflowState).toBe("running");
    expect(failedBody.startError ?? "").toBe("");
    await desk.bridge.drain();
    session.failCreate = null;
    const failedTask = desk.store.tasks.getTask(failedBody.task.id);
    expect(failedTask?.workflow_state).toBe("failed");
    const failedRun = desk.store.runs.getStageRun(failedTask?.current_run_id ?? "");
    expect(failedRun?.error ?? "").toContain("远端拒绝创建代理");
  });

  it("counts a full slot as an accepted autoStart", async () => {
    const session = new FakeSession();
    session.holdWaits = true;
    const desk = await boot(session);
    const auth = await login(desk.app, desk.passphrase);
    const connectionId = await connect(desk, auth);
    const project = await makeProject(desk, auth, "单槽", connectionId);
    setProjectConcurrencyPool(desk.store, project, 1);
    const templateId = await makeTemplate(desk, auth, [stage("开发实现", "agent", 0)]);
    const admin = await issueToken(desk, auth, "管家");

    const first = await agentJson(desk, admin, "POST", "/api/agent/v1/tasks", {
      projectId: project,
      title: "占槽",
      templateId,
      autoStart: true,
    });
    expect(first.status).toBe(201);
    const firstBody = await first.json() as { started: boolean; task: { workflowState: string } };
    expect(firstBody.started).toBe(true);
    expect(firstBody.task.workflowState).toBe("running");

    const second = await agentJson(desk, admin, "POST", "/api/agent/v1/tasks", {
      projectId: project,
      title: "排队",
      templateId,
      autoStart: true,
    });
    expect(second.status).toBe(201);
    const secondBody = await second.json() as { started: boolean; task: { workflowState: string } };
    expect(secondBody.started).toBe(true);
    expect(secondBody.task.workflowState).toBe("waiting_slot");

    const viaTool = await rpc(desk, admin, 91, "tools/call", {
      name: "create_task",
      arguments: { projectId: project, title: "工具排队", templateId, autoStart: true },
    });
    expect(toolFailed(viaTool.body)).toBe(false);
    const packed = JSON.parse(viaTool.body.result?.content?.[0]?.text ?? "{}") as { started?: boolean; task?: { workflowState?: string } };
    expect(packed.started).toBe(true);
    expect(packed.task?.workflowState).toBe("waiting_slot");
  });
});

// Test-only consumer for the attachment workflow described in the README. It
// uses the standard Node HTTP and file APIs, not any Folio CLI implementation.
async function directAttachment(env: NodeJS.ProcessEnv, home: string, segments: string[], init: RequestInit = {}, expected = 200) {
  const stage = Boolean(env.FOLIO_TASK_ID?.trim() || env.FOLIO_STAGE_RUN_ID?.trim());
  let base = env.FOLIO_BASE_URL?.trim();
  let token = env.FOLIO_TOKEN?.trim();
  let url: URL;
  try {
    if (!stage) {
      base ||= env.DESK_URL?.trim();
      token ||= env.DESK_TOKEN?.trim();
    } else if (!token) {
      base = undefined;
    }
    if (!(stage && token) && (!base || !token)) {
      const config = env.FOLIO_CONFIG_PATH?.trim() || path.join(home, ".config", "folio", "config.json");
      const values = JSON.parse(await readFile(config, "utf8")) as { baseUrl?: string; token?: string };
      base ||= values.baseUrl?.trim();
      token ||= values.token?.trim();
    }
    if (!base || !token) throw new Error();
    url = new URL(base);
    if (url.protocol !== "https:" && url.protocol !== "http:") throw new Error();
  } catch {
    throw new Error("Invalid Folio attachment configuration");
  }
  url.pathname = `${url.pathname.replace(/\/+$/, "")}/api/agent/v1/tasks/${segments.map(encodeURIComponent).join("/")}`;
  let response: Response;
  try {
    response = await fetch(url, { ...init, headers: { authorization: `Bearer ${token}` }, redirect: "error" });
  } catch {
    throw new Error("Folio attachment request failed");
  }
  if (response.status !== expected) {
    const body = await response.json().catch(() => undefined) as { error?: { code?: string } } | undefined;
    const code = body?.error?.code;
    throw new Error(`HTTP ${response.status}${code === "bad_file" || code === "too_large" ? ` ${code}` : ""}`);
  }
  return response;
}

async function hashFile(file: string): Promise<string> {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(file)) hash.update(chunk);
  return hash.digest("hex");
}

async function boot(session: FakeSession): Promise<OpenedFolio & { root: string; passphrase: string }> {
  const root = await mkdtemp(path.join(tmpdir(), "folio-m2b-"));
  const dataDir = path.join(root, "desk");
  const desk = openFolio(
    { DESK_DEMO: "0", DESK_DATA_DIR: dataDir, FOLIO_AGENT_BASE_URL: "http://folio.test" },
    { opener: () => session, waitTimeoutMs: 30 },
  );
  const passphrase = fixturePassphrase(desk.store);
  const openedDesk = { ...desk, root, passphrase };
  opened.push(openedDesk);
  return openedDesk;
}

async function connect(desk: OpenedFolio, auth: { cookie: string; csrf: string }): Promise<string> {
  const created = await humanJson(desk, auth, "POST", "/api/connections", { name: "本机", url: "ws://127.0.0.1:6767/ws" });
  expect(created.status).toBe(201);
  const id = ((await created.json()) as { connection: { id: string } }).connection.id;
  expect((await humanJson(desk, auth, "POST", `/api/connections/${id}/watch`, {})).status).toBe(200);
  return id;
}

async function makeProject(desk: OpenedFolio, auth: { cookie: string; csrf: string }, name: string, connectionId: string): Promise<string> {
  const response = await humanJson(desk, auth, "POST", "/api/projects", {
    name,
    defaultConnectionId: connectionId,
    defaultCwd: "/work/app",
  });
  expect(response.status).toBe(201);
  return ((await response.json()) as { project: { id: string } }).project.id;
}

type StageBody = {
  name: string;
  kind: "agent" | "human_only";
  position: number;
  promptTemplate: string;
  modelCandidates: Array<{ provider: string; modeId: null; thinkingOptionId: null }>;
  autoAdvance: boolean;
};

function stage(name: string, kind: StageBody["kind"], position: number): StageBody {
  return {
    name,
    kind,
    position,
    promptTemplate: `${name}角色`,
    modelCandidates: kind === "human_only" ? [] : [{ provider: "omp/viate/grok-4.7", modeId: null, thinkingOptionId: null }],
    autoAdvance: true,
  };
}

async function makeTemplate(desk: OpenedFolio, auth: { cookie: string; csrf: string }, stages: StageBody[]): Promise<string> {
  const catalogConnectionId = stages.some((stage) => stage.kind === "agent") ? catalogConnectionFor(desk.store) : undefined;
  const response = await humanJson(desk, auth, "POST", "/api/templates", {
    name: `模板-${stages[0]?.name}`,
    ...(catalogConnectionId ? { catalogConnectionId } : {}),
    stages,
  });
  expect(response.status).toBe(201);
  return ((await response.json()) as { template: { id: string } }).template.id;
}

async function makeTask(
  desk: OpenedFolio,
  auth: { cookie: string; csrf: string },
  projectId: string,
  title: string,
  templateId: string | null,
): Promise<string> {
  const response = await humanJson(desk, auth, "POST", "/api/tasks", {
    projectId,
    title,
    description: "把功能做完",
    ...(templateId ? { templateId } : {}),
  });
  expect(response.status).toBe(201);
  return ((await response.json()) as { task: { id: string } }).task.id;
}

async function issueToken(
  desk: OpenedFolio,
  auth: { cookie: string; csrf: string },
  name: string,
): Promise<string> {
  const response = await humanJson(desk, auth, "POST", "/api/tokens", { name });
  expect(response.status).toBe(201);
  const body = (await response.json()) as { secret: string; token: { scope: string; canApproveHumanStages: boolean } };
  expect(body.token.scope).toBe("admin");
  expect(body.token.canApproveHumanStages).toBe(true);
  return body.secret;
}

function humanJson(desk: OpenedFolio, auth: { cookie: string; csrf: string }, method: string, pathname: string, body?: unknown): Promise<Response> {
  return Promise.resolve(
    desk.app.request(
      `http://localhost${pathname}`,
      authed(auth, { method, ...(body === undefined ? {} : { body: JSON.stringify(withStoredVersion(desk.store, method, pathname, body)) }) }),
    ),
  );
}

function agentJson(desk: OpenedFolio, token: string, method: string, pathname: string, body?: unknown): Promise<Response> {
  return Promise.resolve(
    desk.app.request(`http://localhost${pathname}`, {
      method,
      headers: {
        authorization: `Bearer ${token}`,
        ...(body === undefined ? {} : { "content-type": "application/json" }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(withStoredVersion(desk.store, method, pathname, body)) }),
    }),
  );
}

function uploadAgentFile(desk: OpenedFolio, token: string, taskId: string, filename: string, body: string | Uint8Array, mime: string): Promise<Response> {
  const form = new FormData();
  const encoded = typeof body === "string" ? new TextEncoder().encode(body) : body;
  const bytes = new Uint8Array(encoded.byteLength);
  bytes.set(encoded);
  form.set("file", new File([bytes], filename, { type: mime }));
  return Promise.resolve(desk.app.request(`http://localhost/api/agent/v1/tasks/${taskId}/attachments`, {
    method: "POST",
    headers: { authorization: `Bearer ${token}` },
    body: form,
  }));
}

async function rpc(
  desk: OpenedFolio,
  token: string,
  id: number,
  method: string,
  params: unknown,
): Promise<{ status: number; body: RpcBody }> {
  const response = await desk.app.request("http://localhost/api/agent/v1/mcp", {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id, method, params: withStoredRpcVersion(desk.store, method, params) }),
  });
  const body = (await response.json()) as RpcBody;
  return { status: response.status, body };
}

type RpcBody = {
  result?: {
    protocolVersion?: string;
    tools?: Array<{ name: string; inputSchema?: { type?: string; properties?: unknown; required?: string[] } }>;
    content?: Array<{ text?: string }>;
    isError?: boolean;
  };
  error?: { code?: number; message?: string };
};

function toolNames(body: RpcBody): string[] {
  return (body.result?.tools ?? []).map((tool) => tool.name);
}

type ToolPayload = {
  task?: { id?: string };
  stages?: unknown[];
  links?: Array<{ peer?: { id?: string }; latestDelivery?: string | null; peerAttachments?: unknown[] }>;
  comment?: { body?: string; stageRunId?: string | null };
  attachment?: { id?: string; filename?: string; taskId?: string; mimeType?: string };
  status?: number;
};

function toolJson(body: RpcBody): ToolPayload {
  const text = body.result?.content?.[0]?.text ?? "";
  return JSON.parse(text) as ToolPayload;
}

function toolFailed(body: RpcBody): boolean {
  return body.result?.isError === true || body.error != null;
}

function toolStatus(body: RpcBody): number {
  if (body.error?.code && body.error.code >= 400 && body.error.code < 600) return body.error.code;
  if (!body.result?.isError) return 200;
  const text = body.result.content?.[0]?.text ?? "";
  try {
    const parsed = JSON.parse(text) as { status?: number };
    if (typeof parsed.status === "number") return parsed.status;
  } catch {
    /* message text */
  }
  return 500;
}

async function load(desk: OpenedFolio, auth: { cookie: string; csrf: string }, taskId: string) {
  const response = await desk.app.request(`http://localhost/api/tasks/${taskId}`, authed(auth));
  expect(response.status).toBe(200);
  return response.json() as Promise<{
    task: { id: string; status: string; workflowState: string };
    stages: Array<{ id: string; status: string }>;
    runs: Array<{ id: string; status: string }>;
  }>;
}
