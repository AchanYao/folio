import { afterEach, describe, expect, it } from "vitest";
import type { OpenedFolio } from "../server/open.js";
import { MAX_ATTACHMENT_BYTES } from "../server/storage/attachments.js";
import { authed, boot, cleanup, login } from "./helpers.js";

type Auth = { cookie: string; csrf: string };
type Desk = OpenedFolio & { root: string; passphrase: string };
type ErrorBody = {
  error?: {
    code?: string;
    message?: string;
    hint?: string;
    translations?: { "zh-CN"?: { message?: string; hint?: string }; en?: { message?: string; hint?: string } };
  };
};

let desk: Desk | undefined;

afterEach(async () => {
  if (!desk) return;
  await desk.close();
  await cleanup(desk.root);
  desk = undefined;
});

describe("human language workflow", () => {
  it.each([
    [4, "自动打回已达硬上限（4/4），需要人工通过或打回。", "Automatic send-backs have reached the hard limit (4/4); a human must approve or send back."],
    [2, "此前因自动打回达到上限而挂起，仍需人工通过或打回。", "Previously paused at the automatic send-back limit; a human must still approve or send back."],
  ] as const)("shows bilingual inbox copy for a parked task with %i send-backs", async (count, chinese, english) => {
    const opened = desk = await boot();
    const auth = await login(opened.app, opened.passphrase);
    const projectId = await project(opened, auth, "Guardrail language");
    const templateId = await template(opened, auth, [stage("Review", "human_only")]);
    expect((await call(opened, auth, "PATCH", `/api/templates/${templateId}`, { body: { version: 0, maxRejects: 2 } })).status).toBe(200);
    const taskId = await task(opened, auth, projectId, "Parked review", templateId);
    expect((await call(opened, auth, "POST", `/api/tasks/${taskId}/start`, { body: {} })).status).toBe(200);
    const now = new Date().toISOString();
    opened.store.tasks.updateTask(taskId, { auto_reject_count: count, updated_at: now });
    opened.store.runs.updateStageRun(opened.store.tasks.getTask(taskId)!.current_run_id!, { auto_reject_parked: 1, updated_at: now });

    const en = await call(opened, auth, "GET", "/api/inbox", { language: "en" });
    expect(inboxItem(await en.json(), taskId)).toMatchObject({ detail: english, detailByLanguage: { "zh-CN": chinese, en: english } });
    const zh = await call(opened, auth, "GET", "/api/inbox", { language: "zh-CN" });
    expect(inboxItem(await zh.json(), taskId).detail).toBe(chinese);
  });

  it("localizes expected_run_required and stale_run without changing status or code", async () => {
    const opened = desk = await boot();
    const auth = await login(opened.app, opened.passphrase);
    const projectId = await project(opened, auth, "语言错误");
    const templateId = await template(opened, auth, [stage("人工", "human_only")]);
    const taskId = await task(opened, auth, projectId, "版本错误", templateId);
    expect((await call(opened, auth, "POST", `/api/tasks/${taskId}/start`, { body: {} })).status).toBe(200);
    const current = opened.store.tasks.getTask(taskId);
    const stageId = current?.current_stage_id ?? "";
    expect(stageId).not.toBe("");

    const en = await call(opened, auth, "POST", `/api/tasks/${taskId}/stages/${stageId}/approve`, {
      language: "en",
      body: { summary: "没带版本" },
    });
    expect(en.status).toBe(400);
    const enBody = await en.json() as ErrorBody;
    expect(enBody.error?.code).toBe("expected_run_required");
    expect(enBody.error?.message).toBe("Pass the current run's expectedRunId to prevent concurrent mistakes.");
    expect(enBody.error?.translations?.["zh-CN"]?.message).toBe("请传入当前运行节点 expectedRunId 以防止并发误操作。");
    expect(enBody.error?.translations?.en?.message).toBe("Pass the current run's expectedRunId to prevent concurrent mistakes.");

    const zh = await call(opened, auth, "POST", `/api/tasks/${taskId}/stages/${stageId}/approve`, {
      language: "zh-CN",
      body: { summary: "没带版本" },
    });
    expect(zh.status).toBe(400);
    const zhBody = await zh.json() as ErrorBody;
    expect(zhBody.error?.code).toBe(enBody.error?.code);
    expect(zhBody.error?.message).toBe("请传入当前运行节点 expectedRunId 以防止并发误操作。");
    expect(zhBody.error?.translations?.en?.message).toBe(enBody.error?.message);

    const legacy = await call(opened, auth, "POST", `/api/tasks/${taskId}/stages/${stageId}/approve`, {
      body: { summary: "没带版本" },
    });
    expect(legacy.status).toBe(400);
    const legacyBody = await legacy.json() as ErrorBody;
    expect(legacyBody.error?.message).toBe("请传入当前运行节点 expectedRunId 以防止并发误操作。");
    expect(legacyBody.error?.translations).toBeUndefined();

    const staleEn = await call(opened, auth, "POST", `/api/tasks/${taskId}/stages/${stageId}/approve`, {
      language: "en",
      body: { summary: "旧版本", expectedRunId: "run_missing" },
    });
    expect(staleEn.status).toBe(409);
    const staleEnBody = await staleEn.json() as ErrorBody;
    expect(staleEnBody.error?.code).toBe("stale_run");
    expect(staleEnBody.error?.message).toBe("This run is no longer in the current stage.");
    expect(staleEnBody.error?.translations?.["zh-CN"]?.message).toBe("这次运行已经不是当前阶段。");

    const staleZh = await call(opened, auth, "POST", `/api/tasks/${taskId}/stages/${stageId}/approve`, {
      language: "zh-CN",
      body: { summary: "旧版本", expectedRunId: "run_missing" },
    });
    expect(staleZh.status).toBe(409);
    const staleZhBody = await staleZh.json() as ErrorBody;
    expect(staleZhBody.error?.code).toBe(staleEnBody.error?.code);
    expect(staleZhBody.error?.message).toBe("这次运行已经不是当前阶段。");
    expect(staleZhBody.error?.translations?.en?.message).toBe(staleEnBody.error?.message);
  });

  it("localizes attachment too_large and keeps the code and status", async () => {
    const opened = desk = await boot();
    const auth = await login(opened.app, opened.passphrase);
    const projectId = await project(opened, auth, "语言附件");
    const taskId = await task(opened, auth, projectId, "大附件");

    const en = await upload(opened, auth, taskId, "en");
    expect(en.status).toBe(413);
    const enBody = await en.json() as ErrorBody;
    expect(enBody.error?.code).toBe("too_large");
    expect(enBody.error?.message).toBe("Attachments cannot exceed 25MB.");
    expect(enBody.error?.translations?.["zh-CN"]?.message).toBe("附件不能超过 25MB。");

    const zh = await upload(opened, auth, taskId, "zh-CN");
    expect(zh.status).toBe(413);
    const zhBody = await zh.json() as ErrorBody;
    expect(zhBody.error?.code).toBe(enBody.error?.code);
    expect(zhBody.error?.message).toBe("附件不能超过 25MB。");
    expect(zhBody.error?.translations?.en?.message).toBe(enBody.error?.message);
  });

  it("serves Agent REST and MCP in standard English while human routes honor the header", async () => {
    const opened = desk = await boot();
    const language = { "x-folio-language": "en" };

    const rest = await opened.app.request("http://localhost/api/agent/v1/tasks", { headers: language });
    expect(rest.status).toBe(401);
    const restBody = await rest.json() as ErrorBody;
    expect(restBody.error?.code).toBe("agent_auth");
    expect(restBody.error?.message).toBe("The agent API requires a Bearer token; a browser session cannot replace it.");
    expect(restBody.error?.translations).toBeUndefined();

    const mcp = await opened.app.request("http://localhost/api/agent/v1/mcp", {
      method: "POST",
      headers: { ...language, "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    });
    expect(mcp.status).toBe(401);
    const mcpBody = await mcp.json() as ErrorBody;
    expect(mcpBody.error?.message).toBe(restBody.error?.message);
    expect(mcpBody.error?.translations).toBeUndefined();

    const human = await opened.app.request("http://localhost/api/tasks", { headers: language });
    expect(human.status).toBe(401);
    const humanBody = await human.json() as ErrorBody;
    expect(humanBody.error?.message).toBe("Sign in first.");
  });

  it("returns a bilingual inbox detail and preserves the embedded run.error", async () => {
    const opened = desk = await boot();
    const auth = await login(opened.app, opened.passphrase);
    const projectId = await project(opened, auth, "语言收件箱");
    const templateId = await template(opened, auth, [stage("人工", "human_only")]);
    const taskId = await task(opened, auth, projectId, "执行失败", templateId);
    expect((await call(opened, auth, "POST", `/api/tasks/${taskId}/start`, { body: {} })).status).toBe(200);
    const started = opened.store.tasks.getTask(taskId);
    const runId = started?.current_run_id ?? "";
    expect(runId).not.toBe("");
    const rawError = "Paseo 原始错误 raw-500";
    const now = new Date().toISOString();
    opened.store.runs.updateStageRun(runId, { status: "awaiting_delivery", error: rawError, updated_at: now });
    opened.store.tasks.updateTask(taskId, { workflow_state: "awaiting_delivery", status: "in_progress", updated_at: now });

    const en = await call(opened, auth, "GET", "/api/inbox", { language: "en" });
    expect(en.status).toBe(200);
    const enItem = inboxItem(await en.json(), taskId);
    expect(enItem.detail).toBe(`Execution error: ${rawError}. Continue in Paseo, or approve or send back in Folio.`);
    expect(enItem.detailByLanguage?.["zh-CN"]).toBe(`执行报错：${rawError}。可以在 Paseo 里继续，或在 Folio 里通过或打回。`);
    expect(enItem.detailByLanguage?.en).toContain(rawError);

    const zh = await call(opened, auth, "GET", "/api/inbox", { language: "zh-CN" });
    const zhItem = inboxItem(await zh.json(), taskId);
    expect(zhItem.detail).toBe(`执行报错：${rawError}。可以在 Paseo 里继续，或在 Folio 里通过或打回。`);
    expect(zhItem.detailByLanguage?.["zh-CN"]).toBe(zhItem.detail);

    const legacy = await call(opened, auth, "GET", "/api/inbox", {});
    const legacyItem = inboxItem(await legacy.json(), taskId);
    expect(legacyItem.detail).toBe(zhItem.detail);
    expect(legacyItem.detailByLanguage).toBeUndefined();
    expect(opened.store.runs.getStageRun(runId)?.error).toBe(rawError);

    const external = "接続できません / upstream 502";
    for (const [reason, expected] of [
      ["连接尚未就绪。", "The connection is not ready."],
      ["连不上这个地址。", "Cannot reach this address."],
      ["未收到 Paseo 答复。", "Paseo did not respond."],
      ["Paseo 连接尚未就绪，没有查证代理。", "The Paseo connection is not ready. The Agent was not verified."],
      ["外部パラメータ不能为空。", "外部パラメータ不能为空。"],
      [external, external],
    ]) {
      const now = new Date().toISOString();
      opened.store.runs.updateStageRun(runId, { status: "running", paseo_unreachable_at: now, paseo_unreachable_reason: `与 Paseo 通信中断：${reason}`, updated_at: now });
      const result = await call(opened, auth, "GET", "/api/inbox", { language: "en" });
      const detail = inboxItem(await result.json(), taskId).detail;
      expect(detail).toContain("Until then, you cannot approve or send back.");
      expect(detail).toContain(`(${expected})`);
      expect(detail).not.toContain("与 Paseo 通信中断：");
    }
  });

  it("writes the same activity bodies and comments under en and zh-CN", async () => {
    const opened = desk = await boot();
    const auth = await login(opened.app, opened.passphrase);
    const projectId = await project(opened, auth, "语言写入");
    const enTask = await task(opened, auth, projectId, "同一次写入", undefined, "awaiting_review", "en");
    const zhTask = await task(opened, auth, projectId, "同一次写入", undefined, "awaiting_review", "zh-CN");
    for (const [id, language] of [[enTask, "en"], [zhTask, "zh-CN"]] as const) {
      const rejected = await call(opened, auth, "POST", `/api/tasks/${id}/reject`, {
        language,
        body: { note: "同样退回" },
      });
      expect(rejected.status).toBe(200);
      const commented = await call(opened, auth, "POST", `/api/tasks/${id}/comments`, {
        language,
        body: { body: "同样的评论" },
      });
      expect(commented.status).toBe(201);
    }

    const activity = (id: string) => opened.store.collaboration.listActivity(id)
      .map((row) => ({ kind: row.kind, body: row.body }))
      .sort((a, b) => a.kind.localeCompare(b.kind) || a.body.localeCompare(b.body));
    const enActivity = activity(enTask);
    const zhActivity = activity(zhTask);
    expect(enActivity).toEqual(zhActivity);
    expect(enActivity.map((row) => row.body)).toEqual(["建立了任务。", "退回：同样退回"]);
    expect(opened.store.collaboration.listComments(enTask).map((row) => row.body)).toEqual(["同样的评论"]);
    expect(opened.store.collaboration.listComments(zhTask).map((row) => row.body)).toEqual(["同样的评论"]);
  });
});

async function project(opened: OpenedFolio, auth: Auth, name: string): Promise<string> {
  const response = await call(opened, auth, "POST", "/api/projects", { body: { name } });
  expect(response.status).toBe(201);
  return await idOf(response, "project");
}

async function template(opened: OpenedFolio, auth: Auth, stages: object[]): Promise<string> {
  const response = await call(opened, auth, "POST", "/api/templates", {
    body: { name: `语言模板-${Math.random()}`, stages: stages.map((item, position) => ({ ...item, position })) },
  });
  expect(response.status).toBe(201);
  return await idOf(response, "template");
}

async function task(
  opened: OpenedFolio,
  auth: Auth,
  projectId: string,
  title: string,
  templateId?: string,
  status?: string,
  language?: string,
): Promise<string> {
  const response = await call(opened, auth, "POST", "/api/tasks", {
    ...(language ? { language } : {}),
    body: { projectId, title, ...(templateId ? { templateId } : {}), ...(status ? { status } : {}) },
  });
  expect(response.status).toBe(201);
  return await idOf(response, "task");
}

function call(
  opened: OpenedFolio,
  auth: Auth,
  method: string,
  pathname: string,
  options: { language?: string; body?: unknown } = {},
): Promise<Response> {
  const headers = new Headers();
  if (options.language !== undefined) headers.set("x-folio-language", options.language);
  const init: RequestInit = {
    method,
    headers,
    ...(method === "GET" ? {} : { body: JSON.stringify(options.body ?? {}) }),
  };
  return Promise.resolve(opened.app.request(`http://localhost${pathname}`, authed(auth, init)));
}

function upload(opened: OpenedFolio, auth: Auth, taskId: string, language: string): Promise<Response> {
  const size = MAX_ATTACHMENT_BYTES + 1;
  const form = new FormData();
  form.set("file", new File([Buffer.alloc(size)], "big.bin", { type: "application/octet-stream" }));
  const headers = new Headers({
    cookie: auth.cookie,
    origin: "http://localhost",
    "x-desk-csrf": auth.csrf,
    "x-folio-language": language,
  });
  return Promise.resolve(opened.app.request(`http://localhost/api/tasks/${taskId}/attachments`, {
    method: "POST",
    headers,
    body: form,
  }));
}

async function idOf(response: Response, key: "project" | "template" | "task"): Promise<string> {
  const payload: unknown = await response.json();
  if (!payload || typeof payload !== "object") throw new Error(`missing ${key}`);
  const nested = key === "project"
    ? ("project" in payload ? payload.project : undefined)
    : key === "template"
      ? ("template" in payload ? payload.template : undefined)
      : ("task" in payload ? payload.task : undefined);
  if (!nested || typeof nested !== "object" || !("id" in nested) || typeof nested.id !== "string") {
    throw new Error(`missing ${key}.id`);
  }
  return nested.id;
}

function inboxItem(payload: unknown, taskId: string): {
  detail: string;
  detailByLanguage?: { "zh-CN": string; en: string };
} {
  if (!payload || typeof payload !== "object" || !("items" in payload) || !Array.isArray(payload.items)) {
    throw new Error("missing inbox items");
  }
  const found = payload.items.find((item: unknown) => item != null && typeof item === "object" && "taskId" in item && item.taskId === taskId);
  if (!found || typeof found !== "object" || !("detail" in found) || typeof found.detail !== "string") {
    throw new Error(`inbox is missing ${taskId}`);
  }
  const byLanguage = "detailByLanguage" in found ? found.detailByLanguage : undefined;
  const detailByLanguage = byLanguage && typeof byLanguage === "object" && "zh-CN" in byLanguage && "en" in byLanguage
    && typeof byLanguage["zh-CN"] === "string" && typeof byLanguage.en === "string"
    ? { "zh-CN": byLanguage["zh-CN"], en: byLanguage.en }
    : undefined;
  return { detail: found.detail, detailByLanguage };
}

function stage(name: string, kind: "human_only"): object {
  return { name, kind, promptTemplate: `${name}角色`, autoAdvance: true };
}