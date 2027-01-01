// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { api } from "../client/src/lib/api.js";
import { LANGUAGE_STORAGE_KEY, LanguageProvider, LanguageSelect } from "../client/src/lib/language.js";
import { SHEET_LENS_STORAGE_KEY } from "../client/src/lib/sheet-lens.js";
import { PASEO_UNREACHABLE_BANNER } from "../client/src/lib/labels.js";
import { TaskDetail } from "../client/src/views/detail.js";
import { Overview } from "../client/src/views/overview.js";
import type { AcceptanceAction, TaskDto } from "../shared/dto/task.js";
import type { ActivityDto } from "../shared/dto/collaboration.js";
import type { InboxItemDto } from "../shared/dto/inbox.js";
import type { StageRunDto, TaskStageDto } from "../shared/dto/workflow.js";

let view: Root | null = null;
const request = api.request.bind(api);

beforeEach(() => {
  localStorage.setItem(SHEET_LENS_STORAGE_KEY, "hybrid");
});

afterEach(() => {
  api.request = request;
  api.language = "zh-CN";
  localStorage.removeItem(LANGUAGE_STORAGE_KEY);
  localStorage.removeItem(SHEET_LENS_STORAGE_KEY);
  view?.unmount();
  view = null;
  document.body.replaceChildren();
});

describe("paseo recovery ui", () => {
  it.each([
    ["running", "running", "无需人工介入"],
    ["running", "starting", "无需人工介入"],
    ["running", "delivered", "等待状态同步"],
    ["waiting_dependencies", "starting", "前置任务满足解锁条件后会自动启动"],
    ["waiting_slot", "starting", "正在排队，资源够用后会自动开始，无需人工介入。"],
    ["waiting_timer", "waiting_timer", "到期后会自动继续"],
    ["waiting_human", "waiting_human", "请人工完成并确认此阶段"],
  ] as const)("explains what to wait for in %s / %s", async (workflow, status, explanation) => {
    const body = payload();
    body.task.workflowState = workflow;
    body.runs[0]!.status = status;
    if (workflow === "waiting_human") {
      body.stages[0]!.kind = "human_only";
      body.runs[0]!.kind = "human_only";
    }
    api.request = (async () => body) as typeof api.request;
    view = createRoot(document.body.appendChild(document.createElement("div")));
    await act(async () => { view?.render(createElement(TaskDetail, props())); });
    const panel = document.querySelector(".decision-panel")!;
    expect(panel.textContent).toContain(explanation);
    expect(panel.textContent).toContain("阶段 1 / 1");
    expect(panel.textContent).toContain("开发");
    if (workflow === "waiting_timer") expect(panel.textContent).not.toContain("跳过等待");
  });

  it.each([
    [null, "未记录具体失败原因（原因未知）"],
    ["ERR_INTERNAL_9042", "原因未知"],
    ["HTTP 500: job 401 failed", "原因未知"],
    ["阶段缺少 Paseo 连接、工作目录或模型。", "缺少必要的连接、工作目录或模型配置"],
    ["缺宿主机连接：到「总览 → 编辑项目」设置默认宿主机连接，或在「流程模板」该阶段单独指定。也可在任务详情把任务移到已配好环境的其他项目。", "缺少必要的连接、工作目录或模型配置"],
    ["找不到前序 worktree：阶段『验收』没有 workspace", "找不到前置阶段的工作区"],
    ["连接端点已变更，无法继续这次运行。", "连接端点已变更"],
    ["阶段『开发』的 worktree 来源已变更。", "工作区来源已变更"],
    ["provider: HTTP 429 Too Many Requests", "配额或频率限制"],
    ["402 Grok Build usage balance exhausted (stopReason=error, model=viate/grok-4.7)", "配额或频率限制"],
    ["HTTP 403 Forbidden", "认证或访问权限"],
    ["Error: connect ECONNREFUSED 127.0.0.1:8000", "连接被拒绝或请求超时"],
  ] as const)("explains a terminal failure (%s) and retains the original diagnostic separately", async (error, explanation) => {
    const body = payload();
    body.task.workflowState = "failed";
    Object.assign(body.runs[0]!, { status: "error", error });
    api.request = (async () => body) as typeof api.request;
    view = createRoot(document.body.appendChild(document.createElement("div")));
    await act(async () => { view?.render(createElement(TaskDetail, props())); });

    const panel = document.querySelector(".decision-panel")!;
    expect(panel.querySelector("p")?.textContent).toContain(explanation);
    expect(panel.querySelector(".raw-diagnostic pre")?.textContent ?? null).toBe(error);
    expect(panel.textContent).not.toContain("在 Paseo 继续");
    expect([...panel.querySelectorAll("button")].map((node) => node.textContent)).toEqual(["打回重做", "流程干预"]);
    await act(async () => { button("流程干预").click(); });
    expect(button("关闭任务")?.disabled).toBe(false);
  });

  describe.each(["failed", "awaiting_delivery"] as const)("diagnostic evidence in %s", (state) => {
    it.each([
      ["Error: ENOENT: no such file or directory, open '/tmp/quota/report.json'", null],
      ["EACCES: permission denied, open '/tmp/forbidden/auth failed.txt'", null],
      ["HTTP 500: reading https://example.invalid/timeout/rate-limit", null],
      ["Error: script \"authentication failed\" exited with code 403", null],
      ["429/reports/usage limit.json", null],
      ["429\nFailed to read local settings", null],
      ["500", null],
      ["Failed to read timeout settings\nRequest timed out", null],
      ["429", ["配额或频率限制", "quota or rate limit", "等待额度恢复", "Wait for the limit to reset"]],
      ["529", ["配额或频率限制", "quota or rate limit", "等待额度恢复", "Wait for the limit to reset"]],
      ["HTTP 429 Too Many Requests", ["配额或频率限制", "quota or rate limit", "等待额度恢复", "Wait for the limit to reset"]],
      ["429 insufficient_quota", ["配额或频率限制", "quota or rate limit", "等待额度恢复", "Wait for the limit to reset"]],
      ["401", ["认证或访问权限", "rejected authentication or access", "核对远端凭证与权限", "Check the remote credentials and permissions"]],
      ["403", ["认证或访问权限", "rejected authentication or access", "核对远端凭证与权限", "Check the remote credentials and permissions"]],
      ["HTTP 403 Forbidden", ["认证或访问权限", "rejected authentication or access", "核对远端凭证与权限", "Check the remote credentials and permissions"]],
      ["Error: connect ECONNREFUSED 127.0.0.1:8000", ["连接被拒绝或请求超时", "connection was refused or the request timed out", "确认远端服务可用", "Check that the remote service is available"]],
    ] as const)("classifies %s without changing diagnostics or available actions", async (raw, known) => {
      const body = payload();
      const terminal = state === "failed";
      body.task.workflowState = state;
      Object.assign(body.runs[0]!, { status: terminal ? "error" : state, error: raw });
      const writes: string[] = [];
      api.request = (async (path: string, init?: RequestInit) => {
        if (init?.method && init.method !== "GET") writes.push(path);
        return body;
      }) as typeof api.request;
      view = createRoot(document.body.appendChild(document.createElement("div")));
      await act(async () => { view?.render(createElement(LanguageProvider, {
        children: [createElement(LanguageSelect, { key: "language" }), createElement(TaskDetail, { key: "detail", ...props() })],
      })); });

      const select = document.querySelector<HTMLSelectElement>(".language-select")!;
      for (const language of ["zh-CN", "en"] as const) {
        await act(async () => {
          select.value = language;
          select.dispatchEvent(new Event("change", { bubbles: true }));
        });
        const en = language === "en";
        const panel = document.querySelector(".decision-panel")!;
        expect(panel.querySelector("p")?.textContent).toContain(known ? known[en ? 1 : 0] : en ? "unknown" : "原因未知");
        const next = panel.querySelector(".decision-next")?.textContent;
        if (terminal && known) {
          expect(next).toContain(known[en ? 3 : 2]);
        } else if (terminal) {
          expect(next).toBe(en ? "You can send back to this stage or an earlier stage to start again." : "可打回当前或更早阶段重做。");
        } else {
          expect(next).toBe(en ? "You can continue in the original Paseo session. Choose based on the result: Send back."
            : "可在 Paseo 原会话继续。 根据结果选择：打回重做。");
        }
        expect(panel.querySelector(".raw-diagnostic pre")?.textContent).toBe(raw);
        expect([...panel.querySelectorAll("button")].map((node) => [node.textContent, node.disabled])).toEqual([[en ? "Send back" : "打回重做", false], [en ? "Workflow actions" : "流程干预", false]]);
      }
      expect(writes).toEqual([]);
    });
  });

  it("keeps a failed execution resumable without promising an unavailable approval", async () => {
    const body = payload();
    const raw = "Request timed out\nPaseo: 原文のまま";
    body.task.workflowState = "awaiting_delivery";
    Object.assign(body.runs[0]!, { status: "awaiting_delivery", error: raw });
    api.request = (async () => body) as typeof api.request;
    view = createRoot(document.body.appendChild(document.createElement("div")));
    await act(async () => { view?.render(createElement(LanguageProvider, {
      children: [createElement(LanguageSelect, { key: "language" }), createElement(TaskDetail, { key: "detail", ...props() })],
    })); });
    const panel = document.querySelector(".decision-panel")!;
    expect(panel.querySelector("p")?.textContent).toContain("连接被拒绝或请求超时");
    expect(panel.textContent).toContain("可在 Paseo 原会话继续");
    expect(panel.textContent).not.toMatch(/通过|验收/);
    const select = document.querySelector<HTMLSelectElement>(".language-select")!;
    await act(async () => {
      select.value = "en";
      select.dispatchEvent(new Event("change", { bubbles: true }));
    });
    expect(panel.querySelector("p")?.textContent).toContain("connection was refused or the request timed out");
    expect(panel.querySelector(".raw-diagnostic pre")?.textContent).toBe(raw);
    expect(panel.textContent).not.toMatch(/approve|accept/i);
  });

  it("switches workflow chrome without replacing the stored idle collection activity", async () => {
    const body = payload();
    body.task.workflowState = "awaiting_delivery";
    body.runs[0]!.status = "awaiting_delivery";
    const raw = "远端代理进程已闲置回收，原会话保留。历史记录校验。";
    body.activity.push({
      id: "act_collection", taskId: body.task.id, actorType: "system", actorName: "Folio",
      kind: "paseo_runtime_collected", body: raw, createdAt: body.task.createdAt,
    });
    api.request = (async () => body) as typeof api.request;
    view = createRoot(document.body.appendChild(document.createElement("div")));
    await act(async () => { view?.render(createElement(LanguageProvider, {
      children: [createElement(LanguageSelect, { key: "language" }), createElement(TaskDetail, { key: "detail", ...props() })],
    })); });
    const select = document.querySelector<HTMLSelectElement>(".language-select")!;
    await act(async () => {
      document.querySelector<HTMLButtonElement>('[data-dossier-toggle="true"]')?.click();
    });
    await act(async () => {
      document.querySelector<HTMLButtonElement>('[data-dossier-tab="props"]')?.click();
    });
    await act(async () => {
      document.querySelector<HTMLElement>(".activity-log > summary")?.click();
    });
    await act(async () => {
      document.querySelector<HTMLElement>(".activity-flow-fold > summary")?.click();
    });
    for (const [language, help] of [["en", "Continue in Paseo"], ["zh-CN", "可在 Paseo 继续对话"]]) {
      await act(async () => {
        select.value = language!;
        select.dispatchEvent(new Event("change", { bubbles: true }));
      });
      expect(document.querySelector(".decision-panel")?.textContent).toContain(help);
      expect(document.querySelector(".activity-log article p")?.textContent).toBe(raw);
    }
  });

  it("keeps only the three remaining workflow controls disabled while communication is interrupted", async () => {
    const body = payload();
    body.task.status = "blocked";
    body.task.workflowState = "blocked";
    body.runs[0]!.status = "running";
    body.runs[0]!.paseoUnreachableAt = "2026-11-30T06:00:00.000Z";
    body.runs[0]!.paseoUnreachableReason = "transport closed (code 1006)";
    body.acceptanceAction = { kind: "approve_final_stage", stageId: "stg_1", expectedRunId: "run_1" };
    const writes: string[] = [];
    api.request = (async (path: string, init?: RequestInit) => {
      if (init?.method === "POST") writes.push(path);
      return body;
    }) as typeof api.request;
    view = createRoot(document.body.appendChild(document.createElement("div")));
    await act(async () => { view?.render(createElement(TaskDetail, props())); });

    expect(document.body.textContent).toContain(PASEO_UNREACHABLE_BANNER);
    expect(document.body.textContent).toContain("通信中断");
    expect(button("流程干预")?.disabled).toBe(false);
    expect(document.querySelector(".unavailable-actions")).toBeNull();
    await act(async () => { button("流程干预").click(); });
    for (const label of ["通过并推进", "验收完成", "打回重做"]) {
      const control = button(label);
      expect(control.disabled).toBe(true);
    }
    expect(document.querySelectorAll(".unavailable-actions button")).toHaveLength(3);
    expect(button("关闭任务")?.disabled).toBe(false);
    expect(document.body.textContent).not.toMatch(/重试当前阶段|重建当前阶段/);
    await act(async () => { button("打回重做").click(); });
    expect(writes).toEqual([]);
  });

  it("shows the redacted execution error and keeps pass and reject available", async () => {
    const body = payload();
    body.task.workflowState = "awaiting_delivery";
    body.runs[0]!.status = "awaiting_delivery";
    body.runs[0]!.error = "disk full（/tmp/folio）";
    body.stages.push({ ...body.stages[0]!, id: "stg_next", position: 1, status: "pending" });
    const writes: Array<{ path: string; body: unknown }> = [];
    api.request = (async (path: string, init?: RequestInit) => {
      if (init?.method === "POST") writes.push({ path, body: JSON.parse(String(init.body)) });
      return body;
    }) as typeof api.request;
    view = createRoot(document.body.appendChild(document.createElement("div")));
    await act(async () => { view?.render(createElement(TaskDetail, props())); });

    expect(document.body.textContent).toContain("disk full（/tmp/folio）");
    expect(document.querySelector(".decision-panel")?.textContent).toContain("可在 Paseo 原会话继续");
    expect(document.body.textContent).toContain("待人工处理");
    expect([...document.querySelectorAll("button")].map((node) => node.textContent?.trim())).not.toContain("通过并推进");
    expect(button("打回重做").disabled).toBe(false);
    expect(document.body.textContent).not.toMatch(/重试当前阶段|重建当前阶段/);
    await act(async () => { button("流程干预").click(); });
    expect(button("通过并推进").disabled).toBe(false);
    expect(writes).toEqual([]);
    await act(async () => { button("通过并推进").click(); });
    expect(button("确认通过并推进")).toBeTruthy();
    expect(writes).toEqual([]);
    await act(async () => { button("确认通过并推进").click(); });
    expect(writes).toEqual([{ path: "/api/tasks/tsk_1/stages/stg_1/approve", body: { summary: "", expectedRunId: "run_1" } }]);
  });

  it.each([
    ["archived", "was archived", "已归档"],
    ["missing", "no longer exists", "已不存在"],
    ["not_resumable", "no resumable session", "无可用持久化会话"],
    ["invalid_workspace", "Workspace was archived or is missing", "工作区已归档或不存在"],
  ] as const)("shows a bilingual reason, not an outage, for %s", async (reason, en, zh) => {
    const body = payload();
    body.task.workflowState = "failed";
    body.task.status = "blocked";
    Object.assign(body.runs[0]!, { status: "error", error: "raw diagnostic", paseoSessionFailure: reason });
    localStorage.setItem(LANGUAGE_STORAGE_KEY, "en");
    api.request = (async () => body) as typeof api.request;
    view = createRoot(document.body.appendChild(document.createElement("div")));
    await act(async () => { view?.render(createElement(LanguageProvider, {
      children: [createElement(LanguageSelect, { key: "language" }), createElement(TaskDetail, { key: "detail", ...props() })],
    })); });
    const panel = document.querySelector(".decision-panel")!;
    expect(panel.textContent).toContain(en);
    expect(panel.querySelector(".raw-diagnostic pre")?.textContent).toBe("raw diagnostic");
    expect(panel.textContent).toContain("Send back");
    expect(button("Send back").disabled).toBe(false);
    expect(document.querySelector(".unavailable-actions")).toBeNull();
    const select = document.querySelector<HTMLSelectElement>(".language-select")!;
    await act(async () => {
      select.value = "zh-CN";
      select.dispatchEvent(new Event("change", { bubbles: true }));
    });
    expect(panel.textContent).toContain(zh);
    expect(panel.querySelector(".raw-diagnostic pre")?.textContent).toBe("raw diagnostic");
    expect(panel.textContent).not.toContain("通信中断");
    expect(button("打回重做").disabled).toBe(false);
  });

  it.each([
    ["找不到前序 worktree：同项目阶段『开发』还没有建过代理", "找不到前置阶段的工作区"],
    ["连接端点已变更，无法复用阶段『开发』的 worktree。", "Paseo 连接端点已变更"],
    ["阶段『开发』的 worktree 来源已变更。", "工作区来源已变更"],
    ["Workspace has no available directory", "工作区已归档或不存在"],
  ] as const)("keeps the actionable workspace cause with the engine's structured flags (%s)", async (raw, explanation) => {
    const body = payload();
    body.task.workflowState = "failed";
    Object.assign(body.runs[0]!, { status: "error", error: raw, paseoSessionFailure: "invalid_workspace", workspaceRestoreSuggested: true });
    api.request = (async () => body) as typeof api.request;
    view = createRoot(document.body.appendChild(document.createElement("div")));
    await act(async () => { view?.render(createElement(TaskDetail, props())); });

    const panel = document.querySelector(".decision-panel")!;
    expect(panel.querySelector("p")?.textContent).toContain(explanation);
    expect(panel.querySelector(".decision-next")?.textContent).toMatch(/先在 Paseo 恢复原 Workspace.*检查工作区配置.*再打回当前阶段重做/);
    expect(panel.querySelector(".raw-diagnostic pre")?.textContent).toBe(raw);
    expect(button("打回重做").disabled).toBe(false);
  });

  describe.each(["flag", "legacy suffix"] as const)("conditional Workspace recovery from %s", (format) => {
    it.each([
      ["ERR_INTERNAL_9042", "原因未知", "unknown", "可打回当前或更早阶段重做。", "You can send back to this stage or an earlier stage to start again."],
      ["HTTP 429 Too Many Requests", "配额或频率限制", "quota or rate limit", "等待额度恢复或调整模型配置后，可打回重做。", "Wait for the limit to reset or adjust the model settings, then send back."],
      ["429", "配额或频率限制", "quota or rate limit", "等待额度恢复或调整模型配置后，可打回重做。", "Wait for the limit to reset or adjust the model settings, then send back."],
    ])("keeps the reason and next step for %s independent of the restore advice", async (raw, zhReason, enReason, zhNext, enNext) => {
      const body = payload();
      body.task.workflowState = "failed";
      body.task.archiveWorkspaceOnWorkflowComplete = true;
      Object.assign(body.runs[0]!, {
        status: "error",
        error: format === "flag" ? raw : `${raw}\n如该 Workspace 已在 Paseo 归档，请先在 Paseo 恢复后再重试本阶段。`,
        workspaceRestoreSuggested: format === "flag" ? true : undefined,
      });
      const writes: string[] = [];
      api.request = (async (path: string, init?: RequestInit) => {
        if (init?.method && init.method !== "GET") writes.push(path);
        return body;
      }) as typeof api.request;
      view = createRoot(document.body.appendChild(document.createElement("div")));
      await act(async () => { view?.render(createElement(LanguageProvider, {
        children: [createElement(LanguageSelect, { key: "language" }), createElement(TaskDetail, { key: "detail", ...props() })],
      })); });

      const select = document.querySelector<HTMLSelectElement>(".language-select")!;
      const panel = document.querySelector(".decision-panel")!;
      for (const language of ["zh-CN", "en"] as const) {
        await act(async () => {
          select.value = language;
          select.dispatchEvent(new Event("change", { bubbles: true }));
        });
        const en = language === "en";
        const reason = panel.querySelector("p")?.textContent;
        expect(reason).toContain(en ? enReason : zhReason);
        expect(reason).not.toMatch(/Workspace|工作区/);
        const next = panel.querySelector(".decision-next")?.textContent;
        expect(next?.startsWith(en ? enNext : zhNext)).toBe(true);
        expect(next).toContain(en ? "If this Workspace was archived in Paseo, restore it there before sending back the current stage."
          : "如该 Workspace 已在 Paseo 归档，请先在 Paseo 恢复后再打回当前阶段重做。");
        expect(panel.querySelector(".raw-diagnostic pre")?.textContent).toBe(raw);
        expect([...panel.querySelectorAll("button")].map((node) => [node.textContent, node.disabled])).toEqual([[en ? "Send back" : "打回重做", false], [en ? "Workflow actions" : "流程干预", false]]);
      }
      expect(writes).toEqual([]);
    });
  });

  it.each(["structured", "legacy"])("localizes the %s Workspace restore instruction only in the current action", async (format) => {
    localStorage.setItem(LANGUAGE_STORAGE_KEY, "en");
    const body = payload();
    body.task.workflowState = "failed";
    body.task.archiveWorkspaceOnWorkflowComplete = true;
    const rawError = "Workspace was not found\nPaseo: ワークスペースが見つかりません";
    const oldHelp = "如该 Workspace 已在 Paseo 归档，请先在 Paseo 恢复后再重试本阶段。";
    const storedError = format === "legacy" ? `${rawError}\n${oldHelp}` : rawError;
    Object.assign(body.runs[0]!, { status: "error", error: storedError });
    if (format === "structured") body.runs[0]!.workspaceRestoreSuggested = true;
    body.activity.push({
      id: "act_failure", taskId: body.task.id, actorType: "system", actorName: "Folio",
      kind: "stage_failed", body: storedError, createdAt: body.task.createdAt,
    });
    api.request = (async () => body) as typeof api.request;
    view = createRoot(document.body.appendChild(document.createElement("div")));
    await act(async () => { view?.render(createElement(LanguageProvider, {
      children: [createElement(LanguageSelect, { key: "language" }), createElement(TaskDetail, { key: "detail", ...props() })],
    })); });
    const panel = document.querySelector(".decision-panel")!;
    expect(panel.querySelector(".raw-diagnostic pre")?.textContent).toBe(rawError);
    expect(panel.textContent).toContain("If this Workspace was archived in Paseo, restore it there before sending back the current stage.");
    expect(panel.textContent).not.toContain("先在 Paseo 恢复");
    if (format === "legacy") {
      await act(async () => {
        document.querySelector<HTMLButtonElement>('[data-dossier-toggle="true"]')?.click();
      });
      await act(async () => {
        document.querySelector<HTMLButtonElement>('[data-dossier-tab="props"]')?.click();
      });
      await act(async () => {
        document.querySelector<HTMLElement>(".activity-log > summary")?.click();
      });
      expect(document.querySelector(".activity-log")?.textContent).toContain(oldHelp);
    }
    expect(button("Send back").disabled).toBe(false);
    const select = document.querySelector<HTMLSelectElement>(".language-select")!;
    await act(async () => {
      select.value = "zh-CN";
      select.dispatchEvent(new Event("change", { bubbles: true }));
    });
    expect(panel.querySelector(".raw-diagnostic pre")?.textContent).toBe(rawError);
    expect(panel.textContent).toContain("请先在 Paseo 恢复后再打回当前阶段重做。");
    expect(panel.textContent).not.toContain(oldHelp);
    if (format === "legacy") expect(document.querySelector(".activity-log")?.textContent).toContain(oldHelp);
    expect(button("打回重做").disabled).toBe(false);
  });

  it.each([
    ["zh-CN", "此任务没有流程，等待人工验收。", "验收通过"],
    ["en", "This task has no workflow. Waiting for human acceptance.", "Accept"],
  ] as const)("offers unstaged acceptance without naming the historical reviewer in %s", async (language, explanation, accept) => {
    localStorage.setItem(LANGUAGE_STORAGE_KEY, language);
    const body = payload();
    body.task.workflowState = "idle";
    body.task.status = "awaiting_review";
    body.task.templateId = null;
    body.task.reviewerName = "Legacy reviewer BETA";
    body.stages = [];
    body.runs = [];
    body.acceptanceAction = { kind: "accept_task", stageId: null, expectedRunId: null };
    const writes: string[] = [];
    api.request = (async (path: string, init?: RequestInit) => {
      if (init?.method === "POST") writes.push(path);
      return body;
    }) as typeof api.request;
    view = createRoot(document.body.appendChild(document.createElement("div")));
    await act(async () => view?.render(<LanguageProvider><TaskDetail {...props()} /></LanguageProvider>));

    expect(document.querySelector(".decision-panel")?.textContent).toContain(explanation);
    expect(document.body.textContent).not.toContain(body.task.reviewerName);
    await act(async () => button(accept).click());
    expect(writes).toEqual(["/api/tasks/tsk_1/accept"]);
  });

  it("keeps explicit final human acceptance directly available", async () => {
    const body = payload();
    body.task.workflowState = "waiting_human";
    body.task.status = "awaiting_review";
    body.stages[0]!.kind = "human_only";
    body.runs[0]!.kind = "human_only";
    body.runs[0]!.status = "waiting_human";
    body.acceptanceAction = { kind: "approve_final_stage", stageId: "stg_1", expectedRunId: "run_1" };
    const writes: Array<{ path: string; body: unknown }> = [];
    api.request = (async (path: string, init?: RequestInit) => {
      if (init?.method === "POST") writes.push({ path, body: JSON.parse(String(init.body)) });
      return body;
    }) as typeof api.request;
    view = createRoot(document.body.appendChild(document.createElement("div")));
    await act(async () => { view?.render(createElement(TaskDetail, props())); });

    expect(button("验收完成").disabled).toBe(false);
    expect(document.body.textContent).not.toContain("流程干预");
    expect(button("关闭任务").disabled).toBe(false);
    await act(async () => { button("验收完成").click(); });
    expect(writes).toEqual([{ path: "/api/tasks/tsk_1/stages/stg_1/approve", body: { summary: "", expectedRunId: "run_1" } }]);
  });

  it.each([
    { workflow: "running", status: "starting", unreconciled: true, primary: true, help: "请先在 Paseo 核实远端是否已启动" },
    { workflow: "failed", status: "error", unreconciled: false, primary: false, help: "可打回当前或更早阶段重做" },
    { workflow: "awaiting_delivery", status: "awaiting_delivery", unreconciled: false, primary: true, help: "可在 Paseo 继续对话" },
    { workflow: "waiting_human", status: "waiting_human", unreconciled: false, primary: true, help: "可在 Paseo 继续对话" },
    { workflow: "blocked", status: "running", unreconciled: false, primary: false, help: "自动化流程不会代批" },
  ] as const)("offers only the relevant actions for $workflow / $status", async ({ workflow, status, unreconciled, primary, help }) => {
    const body = payload();
    body.task.workflowState = workflow;
    body.runs[0]!.status = status;
    body.runs[0]!.unreconciled = unreconciled;
    if (unreconciled) {
      body.runs[0]!.spawnNonce = "nonce_1";
      body.runs[0]!.paseoAgentId = null;
    }
    body.stages.push({ ...body.stages[0]!, id: "stg_next", position: 1, status: "pending" });
    api.request = (async () => body) as typeof api.request;
    view = createRoot(document.body.appendChild(document.createElement("div")));
    await act(async () => { view?.render(createElement(TaskDetail, props())); });

    expect(document.querySelector(".decision-panel")?.textContent).toContain(help);
    if (unreconciled) {
      expect(document.querySelector(".decision-panel h3")?.getAttribute("data-kind")).toBe("needs_check");
      expect(document.querySelector(".decision-panel")?.textContent).toContain("未能再次自动创建");
    }
    expect(document.body.textContent).not.toMatch(/重试|重建当前阶段/);
    expect(button("打回重做").disabled).toBe(false);
    const actions = [...document.querySelectorAll(".workflow-controls button")].map((control) => control.textContent?.trim());
    expect(actions).toEqual(["打回重做", "流程干预"]);
    await act(async () => { button("流程干预").click(); });
    if (primary) expect(button("通过并推进")).toBeTruthy();
    else expect([...document.querySelectorAll("button")].some((control) => control.textContent === "通过并推进")).toBe(false);
    expect(button("关闭任务")).toBeTruthy();
  });

  it("discards a pending reject when the detail refreshes to a replacement run", async () => {
    const unreconciled = payload();
    Object.assign(unreconciled.runs[0]!, { status: "starting", unreconciled: true, spawnNonce: "nonce_1", paseoAgentId: null });
    const replacement = payload();
    replacement.task.currentRunId = "run_2";
    replacement.task.autoRejectCount = 1;
    replacement.runs = [
      { ...unreconciled.runs[0]!, status: "rejected", unreconciled: false },
      { ...replacement.runs[0]!, id: "run_2", attempt: 2 },
    ];
    let detail = unreconciled;
    const writes: { path: string; body: unknown }[] = [];
    api.request = (async (path, init) => {
      if (init?.method === "POST") writes.push({ path, body: JSON.parse(String(init.body)) });
      return detail;
    }) as typeof api.request;
    view = createRoot(document.body.appendChild(document.createElement("div")));
    await act(async () => { view?.render(createElement(TaskDetail, props())); });
    expect(document.querySelector(".decision-panel h3")?.textContent).toBe("待对账");
    await act(async () => { button("打回重做").click(); });
    await fillRejectReason("已核实尝试 1 未启动");
    detail = structuredClone(unreconciled);
    await act(async () => { view?.render(createElement(TaskDetail, { ...props(), revision: 1 })); });
    expect(document.querySelector<HTMLTextAreaElement>(".reject-form textarea")?.value).toBe("已核实尝试 1 未启动");

    detail = replacement;
    await act(async () => { view?.render(createElement(TaskDetail, { ...props(), revision: 2 })); });
    expect(document.querySelector(".decision-panel h3")?.textContent).toBe("运行中");
    const staleSubmit = [...document.querySelectorAll("button")].find((control) => control.textContent === "确认打回");
    await act(async () => { staleSubmit?.click(); });
    expect(writes).toEqual([]);
    expect(staleSubmit).toBeUndefined();
    expect(document.querySelector(".decision-panel [role=status]")?.textContent).toContain("原打回草稿已清除");

    await act(async () => { button("打回重做").click(); });
    expect(document.querySelector<HTMLTextAreaElement>(".reject-form textarea")?.value).toBe("");
    await fillRejectReason("尝试 2 的产出需要返工");
    await act(async () => { button("确认打回").click(); });
    expect(writes).toEqual([{
      path: "/api/tasks/tsk_1/stages/stg_1/reject",
      body: { targetStageId: "stg_1", reason: "尝试 2 的产出需要返工", expectedRunId: "run_2", expectedUnreconciled: false },
    }]);
  });

  it("discards the unreconciled reject when the same run is adopted", async () => {
    const pending = payload();
    Object.assign(pending.runs[0]!, { status: "starting", unreconciled: true, spawnNonce: "nonce_1", paseoAgentId: null });
    let detail = pending;
    const writes: unknown[] = [];
    api.request = (async (_path, init) => {
      if (init?.method === "POST") writes.push(JSON.parse(String(init.body)));
      return detail;
    }) as typeof api.request;
    view = createRoot(document.body.appendChild(document.createElement("div")));
    await act(async () => { view?.render(createElement(TaskDetail, props())); });
    expect(document.querySelector(".decision-panel h3")?.textContent).toBe("待对账");
    await act(async () => { button("打回重做").click(); });
    await fillRejectReason("尝试 1 未启动");

    detail = payload(); // The directory has now found the original Agent, not a replacement attempt.
    await act(async () => { view?.render(createElement(TaskDetail, { ...props(), revision: 1 })); });
    expect(document.querySelector(".decision-panel h3")?.textContent).toBe("运行中");
    const staleSubmit = [...document.querySelectorAll("button")].find((control) => control.textContent === "确认打回");
    await act(async () => { staleSubmit?.click(); });
    expect(writes).toEqual([]);
    expect(staleSubmit).toBeUndefined();
    expect(document.querySelector(".decision-panel [role=status]")?.textContent).toContain("原打回草稿已清除");

    await act(async () => { button("打回重做").click(); });
    expect(document.querySelector<HTMLTextAreaElement>(".reject-form textarea")?.value).toBe("");
    await fillRejectReason("当前尝试的产出需要返工");
    await act(async () => { button("确认打回").click(); });
    expect(writes).toEqual([{
      targetStageId: "stg_1", reason: "当前尝试的产出需要返工", expectedRunId: "run_1", expectedUnreconciled: false,
    }]);
  });

  it("labels inbox rows for an interrupted Paseo connection and an execution error", async () => {
    const triage = {
      priority: "none",
      waitingSince: "2026-11-30T06:00:00.000Z",
      blockedDependentsCount: 0,
      blockedDependents: [],
      rejectRisk: { level: "none", count: 0, softLimit: 3, hardLimit: 6, parked: false },
      waitingActor: { kind: "stage_agent", label: "开发" },
    } satisfies Pick<InboxItemDto, "priority" | "waitingSince" | "blockedDependentsCount" | "blockedDependents" | "rejectRisk" | "waitingActor">;
    const inbox: InboxItemDto[] = [
      {
        ...triage,
        taskId: "tsk_1",
        title: "通信中断",
        projectName: "Folio",
        status: "blocked",
        reason: "paseo_unreachable",
        detail: "与 Paseo 通信中断，运行保持，恢复后自动查证。",
        updatedAt: "2026-11-30T06:00:00.000Z",
        stageKind: "agent",
        stageName: "开发",
        workflowState: "blocked",
      },
      {
        ...triage,
        taskId: "tsk_2",
        title: "执行报错",
        projectName: "Folio",
        status: "in_progress",
        reason: "execution_error",
        detail: "执行报错：disk full。",
        updatedAt: "2026-11-30T06:00:00.000Z",
        stageKind: "agent",
        stageName: "开发",
        workflowState: "awaiting_delivery",
      },
    ];
    view = createRoot(document.body.appendChild(document.createElement("div")));
    await act(async () => {
      view?.render(createElement(Overview, {
        projects: [],
        templates: [],
        inbox,
        connections: [],
        onOpenTask: () => undefined,
        onOpenProject: () => undefined,
        onOpenStatus: () => undefined,
        onOpenAgents: () => undefined,
        onOpenScheduling: () => undefined,
        onNewProject: () => undefined,
        onChanged: () => undefined,
      }));
    });
    const rows = [...document.querySelectorAll<HTMLButtonElement>("#overview-inbox .row-link")];
    expect(rows).toHaveLength(2);
    expect(rows.some((row) => row.querySelector(".inbox-next"))).toBe(false);
    const disconnected = rows.find((item) => item.querySelector(".row-title")?.textContent === "通信中断")!;
    expect(disconnected.querySelector(".inbox-row-head")?.textContent).toContain("通信中断");
    expect(disconnected.querySelector(".inbox-meta")?.textContent).toContain("与 Paseo 通信中断，运行保持，恢复后自动查证。");
    const failed = rows.find((item) => item.querySelector(".row-title")?.textContent === "执行报错")!;
    expect(failed.querySelector(".inbox-row-head")?.textContent).toContain("待人工处理");
    expect(failed.querySelector(".inbox-meta")?.textContent).toContain("执行报错：disk full。");
    expect(document.querySelector("#overview-inbox")?.textContent).not.toContain("下一步 ·");
  });
});

async function fillRejectReason(value: string) {
  const field = document.querySelector<HTMLTextAreaElement>(".reject-form textarea");
  if (!field) throw new Error("Missing reject reason field");
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(field, value);
    field.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

function props() {
  return {
    taskId: "tsk_1",
    projects: [],
    connections: [],
    humanName: "负责人",
    revision: 0,
    onChanged: () => undefined,
    onClose: () => undefined,
    onOpenTask: () => undefined,
  };
}

function payload(): { task: TaskDto; acceptanceAction: AcceptanceAction | null; artifacts: []; activity: ActivityDto[]; associations: []; dispatches: []; stages: TaskStageDto[]; runs: StageRunDto[]; comments: []; attachments: []; links: []; currentWorkspace: null } {
  const createdAt = "2026-11-30T00:00:00.000Z";
  const task: TaskDto = {
    id: "tsk_1",
    projectId: "prj_1",
    projectName: "Folio",
    title: "断联恢复",
    description: "",
    status: "in_progress",
    priority: "none",
    completedAt: null,
    taskTypeId: null,
    taskType: null,
    ownerType: "human",
    ownerName: "负责人",
    ownerAgentKey: null,
    reviewerName: "",
    nextAction: "",
    acceptanceCriteria: "",
    createdAt,
    updatedAt: createdAt,
    templateId: "tpl_1",
    currentStageId: "stg_1",
    currentRunId: "run_1",
    workflowState: "running",
    closedAt: null, closedBy: null, closeReason: null,
    externalRef: null,
    externalUrl: "",
    externalSourceId: null,
    archiveAgentOnStageDeliver: false,
    reuseStageAgent: false,
    archiveWorkspaceOnWorkflowComplete: false,
    maxRejects: 3,
    rejectLimitPrompt: "",
    autoRejectCount: 0,
    autoRejectSourceStageId: null,
    worktreeEnabled: null,
    worktreeBase: null,
  };
  const stage: TaskStageDto = {
    id: "stg_1",
    taskId: task.id,
    sourceStageId: null,
    position: 0,
    name: "开发",
    kind: "agent",
    promptTemplate: "",
    connectionId: "con_1",
    cwd: "/work/app",
    provider: "omp/viate/grok-4.7",
    modeId: null,
    thinkingOptionId: null,
    modelCandidates: [],
    isolateWorkspace: false,
    autoAdvance: false,
    delaySeconds: null,
    waitUntil: null,
    waitUntilTime: null,
    waitTimezone: null,
    defaultRejectPosition: null,
    allowAgentEditTask: false,
    allowAgentSpawnTasks: false,
    allowAgentEditFutureStages: false,
    hostWeight: null,
    resourceClaims: [],
    timeoutSeconds: null,
    timeoutEscalation: null,
    status: "active",
    createdAt,
    updatedAt: createdAt,
  };
  const run: StageRunDto = {
    id: "run_1",
    taskId: task.id,
    taskStageId: stage.id,
    attempt: 1,
    kind: "agent",
    status: "running",
    connectionId: "con_1",
    paseoAgentId: "agt_1",
    paseoAgentTitle: "开发",
    provider: "omp/viate/grok-4.7",
    candidateIndex: 0,
    fallbackHistory: [],
    cwd: "/work/app",
    wakeAt: null,
    deliverySummary: null,
    deliveredBy: null,
    lastMessage: null,
    error: null,
    startedAt: createdAt,
    finishedAt: null,
    updatedAt: createdAt,
    spawnNonce: null,
    unreconciled: false,
    autoRejectParked: false,
    paseoUnreachableAt: null,
    paseoUnreachableReason: null,
    paseoWorkspaceId: null,
    usage: null,
    timeoutEscalatedAt: null,
    timeoutSnoozedUntil: null,
    timeoutEscalationCount: 0,
  };
  return {
    task,
    acceptanceAction: null,
    artifacts: [],
    activity: [],
    associations: [],
    dispatches: [],
    stages: [stage],
    runs: [run],
    comments: [],
    attachments: [],
    links: [],
    currentWorkspace: null,
  };
}

function button(label: string): HTMLButtonElement {
  const found = [...document.querySelectorAll("button")].find((item) => item.textContent?.trim() === label);
  if (!found) throw new Error(`missing button ${label}`);
  return found as HTMLButtonElement;
}