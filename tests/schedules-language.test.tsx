// @vitest-environment happy-dom
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { Feedback } from "../client/src/components/ui/feedback.js";
import { api } from "../client/src/lib/api.js";
import { LANGUAGE_STORAGE_KEY, LanguageProvider, LanguageSelect } from "../client/src/lib/language.js";
import { Schedules } from "../client/src/views/schedules.js";
import type { ConnectionDto } from "../shared/dto/connection.js";
import type { ProjectDto } from "../shared/dto/task.js";
import type { ScheduleDetailDto, ScheduleRunDto } from "../shared/dto/schedules.js";
import type { TaskStatus } from "../shared/vocab.js";

let root: Root | undefined;

async function mount(view: ReactNode, respond: (url: string, method: string, body: string | undefined) => unknown) {
  localStorage.setItem(LANGUAGE_STORAGE_KEY, "en");
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => Response.json(respond(url, init?.method ?? "GET", typeof init?.body === "string" ? init.body : undefined)));
  const host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
  await act(async () => root!.render(<LanguageProvider><LanguageSelect />{view}<Feedback /></LanguageProvider>));
  return host;
}

function button(label: string, scope: ParentNode = document) {
  return [...scope.querySelectorAll("button")].find((node) => node.textContent?.trim() === label);
}

async function click(target: HTMLButtonElement | undefined) {
  expect(target).toBeDefined();
  await act(async () => target!.click());
}

async function choose(language: "en" | "zh-CN") {
  const picker = document.querySelector(".language-select") as HTMLSelectElement;
  await act(async () => {
    picker.value = language;
    picker.dispatchEvent(new Event("change", { bubbles: true }));
  });
}

function setValue(control: HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement, value: string) {
  const prototype = control instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : control instanceof HTMLSelectElement ? HTMLSelectElement.prototype : HTMLInputElement.prototype;
  Object.getOwnPropertyDescriptor(prototype, "value")!.set!.call(control, value);
  control.dispatchEvent(new Event(control instanceof HTMLSelectElement ? "change" : "input", { bubbles: true }));
}

async function submit(scope: ParentNode) {
  const form = scope.querySelector("form")!;
  await act(async () => form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })));
}

const dialog = () => document.querySelector<HTMLElement>('[role="dialog"]')!;

afterEach(async () => {
  await act(async () => root?.unmount());
  root = undefined;
  document.body.replaceChildren();
  localStorage.clear();
  api.csrf = null;
  vi.unstubAllGlobals();
});

it("renders an empty offline schedule list in English and switches the copy in place", async () => {
  const raw = "Paseo raw error · 原文";
  await mount(<Schedules connections={[]} />, (url) => {
    if (url === "/api/schedules") {
      return { hosts: [
        { connectionId: "off", connectionName: "Offline host", online: false, error: null, schedules: [] },
        { connectionId: "diag", connectionName: "Diag host", online: false, error: "The host is not connected.", errorByLanguage: { "zh-CN": "宿主机当前未连接。", en: "The host is not connected." }, schedules: [] },
        { connectionId: "raw", connectionName: "Raw host", online: false, error: raw, schedules: [] },
      ] };
    }
    throw new Error(`Unexpected ${url}`);
  });
  const text = () => document.body.textContent ?? "";
  expect(text()).toContain("Schedules");
  expect(button("Refresh")).toBeDefined();
  expect(button("+ New schedule")).toBeDefined();
  expect(text()).toContain("Offline host: Could not load the schedule list.");
  expect(text()).toContain("Diag host: The host is not connected.");
  expect(text()).toContain(`Raw host: ${raw}`);
  expect(text()).toContain("No schedules to show. The host above did not return a list, which does not mean there are no schedules.");
  expect(text()).toContain("Select a schedule to view its configuration and run log.");
  expect(text()).not.toContain("定时任务");
  expect(document.querySelector('[aria-label="Filter hosts"]')).not.toBeNull();
  await choose("zh-CN");
  expect(text()).toContain("定时任务");
  expect(button("刷新")).toBeDefined();
  expect(text()).toContain("Offline host：未能读取定时任务列表。");
  expect(text()).toContain("Diag host：宿主机当前未连接。");
  expect(text()).toContain(`Raw host：${raw}`);
  expect(text()).toContain("上方宿主机未能返回列表，不代表没有定时任务。");
  expect(text()).not.toContain("还没有定时任务。");
});

const now = "2026-12-01T01:00:00.000Z";
const schedule: ScheduleDetailDto = {
  id: "sch_morning", connectionId: "con_host", connectionName: "Morning host", name: "Morning", prompt: "Check the login copy",
  promptRedacted: false, cadence: { type: "cron", expression: "0 9 * * *", timezone: "UTC" },
  target: {
    type: "new-agent",
    config: {
      provider: "omp", model: "grok", cwd: "/work/app", modeId: "full", thinkingOptionId: "high", isolation: "worktree", archiveOnFinish: true,
      mcpServers: { folio: { command: "folio", args: "mcp" }, empty: {} },
    },
  },
  status: "active", createdAt: now, updatedAt: now, nextRunAt: null, lastRunAt: null, pausedAt: null, expiresAt: null, maxRuns: 3, runs: [],
};

it("renders schedule details, logs, and MCP fields in English, then in Chinese", async () => {
  const runs: ScheduleRunDto[] = [{
    id: "run_ok", scheduledFor: now, startedAt: now, endedAt: null, status: "succeeded", agentId: null, workspaceId: null,
    output: "done", error: "boom",
    importedTask: { id: "tsk_old", title: "Existing", projectId: "prj", projectName: "Follow-up", status: "backlog", workflowState: "idle" },
  }];
  await mount(<Schedules connections={[]} />, (url) => {
    if (url === "/api/schedules") return { hosts: [{ connectionId: schedule.connectionId, connectionName: schedule.connectionName, online: true, schedules: [schedule] }] };
    if (url === `/api/connections/${schedule.connectionId}/schedules/${schedule.id}`) return { schedule };
    if (url.endsWith("/logs")) return { runs };
    throw new Error(`Unexpected ${url}`);
  });
  expect(document.body.textContent).toContain("0 9 * * * UTC · Next Not scheduled");
  expect(document.body.textContent).toContain("New session");
  expect(document.body.textContent).toContain("Enabled");
  await click(document.querySelector<HTMLButtonElement>("[data-schedule-id]") ?? undefined);
  const text = () => document.body.textContent ?? "";
  expect(text()).toContain("Configuration");
  expect(text()).toContain("Prompt");
  expect(text()).not.toContain("提示词 (Prompt)");
  expect(text()).toContain("New session · omp/grok · mode full · thinking high · /work/app · worktree · archive Yes");
  expect(text()).toContain("Limit");
  expect(text()).toContain("3 · Expires None");
  expect(text()).toContain("Last run");
  expect(text()).toContain("Not run yet");
  expect(text()).toContain("Existing MCP servers show only the name and keys. Credentials are redacted on the server.");
  expect(text()).toContain("command, args");
  expect(text()).toContain("No fields");
  expect(text()).toContain("Run log");
  expect(text()).toContain("Succeeded");
  expect(text()).toContain("Not finished");
  expect(text()).toContain("Triggered");
  expect(text()).toContain("Agent None");
  expect(button("Output")).toBeUndefined();
  expect(document.querySelector("summary")?.textContent).toBe("Output");
  expect(text()).toContain("Task created · Backlog · Follow-up");
  expect(button("Open task")).toBeDefined();
  await choose("zh-CN");
  expect(text()).toContain("提示词 (Prompt)");
  expect(text()).toContain("新建会话 · omp/grok · 模式 full · 思考档 high · /work/app · worktree · 归档 是");
  expect(text()).toContain("3 · 过期 无");
  expect(text()).toContain("尚未运行");
  expect(text()).toContain("command、args");
  expect(text()).toContain("无字段");
  expect(text()).toContain("已建待办 · 待办 · Follow-up");
  expect(text()).toContain("已成功");
});

it("renders the import preview and a live language switch without rewriting the saved text", async () => {
  api.csrf = "csrf_ui";
  const counts = { backlog: 0, in_progress: 0, blocked: 0, awaiting_review: 0, done: 0, closed: 0 } satisfies Record<TaskStatus, number>;
  const project = {
    id: "prj_follow", name: "Follow-up", summary: "", defaultTemplateId: null, defaultConnectionId: null, defaultCwd: "",
    defaultModelCandidates: [], defaultPromptTemplate: "",
    archivedAt: null,
    maxConcurrency: 0, worktreeBase: null, worktreeEnabled: true, version: 0, createdAt: now, updatedAt: now, counts, isDefault: true,
  } satisfies ProjectDto;
  const agentSchedule: ScheduleDetailDto = {
    ...schedule, target: { type: "agent", agentId: "agt_target" },
  };
  const run: ScheduleRunDto = {
    id: "run_ok", scheduledFor: now, startedAt: now, endedAt: now, status: "succeeded", agentId: "agt_target", workspaceId: "ws", output: "needs follow-up", error: null,
  };
  const preview = {
    existingTask: null,
    source: {
      connectionId: agentSchedule.connectionId, connectionName: agentSchedule.connectionName, scheduleId: agentSchedule.id, scheduleName: agentSchedule.name,
      runId: run.id, status: "succeeded", scheduledFor: now, startedAt: now, endedAt: now, agentId: "agt_target", workspaceId: "ws",
    },
    draft: { title: "Follow up the run", description: "snapshot body" },
    truncation: { truncated: true, originalOutputLength: 24000, savedOutputLength: 18000, maxDescriptionLength: 20000 },
    previewToken: "prv_seen",
  };
  await mount(<Schedules connections={[]} projects={[project]} />, (url) => {
    if (url === "/api/schedules") return { hosts: [{ connectionId: agentSchedule.connectionId, connectionName: agentSchedule.connectionName, online: true, schedules: [agentSchedule] }] };
    if (url === `/api/connections/${agentSchedule.connectionId}/schedules/${agentSchedule.id}`) return { schedule: agentSchedule };
    if (url.endsWith("/logs")) return { runs: [run] };
    if (url.endsWith("/task-preview")) return preview;
    throw new Error(`Unexpected ${url}`);
  });
  await click(document.querySelector<HTMLButtonElement>("[data-schedule-id]") ?? undefined);
  await click(button("Create task"));
  const text = () => dialog().textContent ?? "";
  expect(dialog().getAttribute("lang")).toBeNull();
  expect(dialog().querySelector(".dialog-title")?.textContent).toBe("Create task");
  expect(text()).toContain("This creates one unstarted task in the selected project.");
  expect(text()).toContain("Host: Morning host (con_host)");
  expect(text()).toContain("Schedule: Morning (sch_morning)");
  expect(text()).toContain(`Run: ${run.id}`);
  expect(text()).toContain("Output truncated: the redacted output was 24000 characters and 18000 were kept.");
  expect(text()).toContain("snapshot body");
  expect(text()).toContain("It will not start automatically.");
  expect(dialog().querySelector('[aria-label="Select a project"]')).not.toBeNull();
  await choose("zh-CN");
  expect(dialog().querySelector(".dialog-title")?.textContent).toBe("转为待办");
  expect(text()).toContain("原脱敏输出 24000 个字符，保留 18000 个字符");
  expect(text()).toContain("宿主机：Morning host（con_host）");
  expect(text()).toContain("确认后不会自动启动。");
  expect(text()).toContain("snapshot body");
  expect(dialog().getAttribute("lang")).toBeNull();
});

it("switches form validation, both targets, and confirmation copy without resubmitting", async () => {
  const connection = { id: "host", name: "Live host", connection: "connected", freshness: "live", agents: [] } as unknown as ConnectionDto;
  await mount(<Schedules connections={[connection]} />, (url, method) => {
    if (url === "/api/schedules") return { hosts: [{ connectionId: connection.id, connectionName: connection.name, online: true, schedules: [] }] };
    if (url === "/api/connections/host/catalog") return { providers: [], projects: [] };
    throw new Error(`Unexpected ${method} ${url}`);
  });
  await click(button("+ New schedule"));
  expect(dialog().getAttribute("lang")).toBeNull();
  expect(dialog().textContent).toContain("The schedule is saved on the selected Paseo host. Each run starts a new Agent session on that host. Folio MCP is not injected.");
  expect(dialog().querySelector('[aria-label="Model"]')).not.toBeNull();
  setValue(dialog().querySelector<HTMLSelectElement>('[aria-label="Schedule target"]')!, "agent");
  expect(dialog().textContent).toContain("Each run sends the prompt to the selected existing Agent session.");
  expect(dialog().querySelector('[aria-label="Model"]')).toBeNull();
  expect(dialog().textContent).toContain("This host has no existing sessions to choose.");
  await submit(dialog());
  expect(dialog().textContent).toContain("Select an existing Agent session, or enter its ID.");
  await choose("zh-CN");
  expect(dialog().querySelector(".dialog-title")?.textContent).toBe("新建定时任务");
  expect(dialog().textContent).toContain("请选择或填写一个已有 Agent 会话。");
  expect(dialog().textContent).toContain("发往所选已有 Agent 会话");
  await choose("en");
  setValue(dialog().querySelector<HTMLSelectElement>('[aria-label="Schedule target"]')!, "new-agent");
  setValue(dialog().querySelector<HTMLInputElement>('[inputmode="numeric"]')!, "0");
  await submit(dialog());
  expect(dialog().textContent).toContain("Maximum runs must be a positive integer.");
  setValue(dialog().querySelector<HTMLInputElement>('[inputmode="numeric"]')!, "1000001");
  await submit(dialog());
  expect(dialog().textContent).toContain("Maximum runs must be from 1 to 1000000.");
  await choose("zh-CN");
  expect(dialog().textContent).toContain("最大运行次数需在 1 到 1000000 之间");
  await choose("en");
  await click(button("Cancel", dialog()));

  await act(async () => root?.unmount());
  document.body.replaceChildren();
  const editable = { ...schedule, connectionId: connection.id, connectionName: connection.name, promptRedacted: true, prompt: "secret [redacted]" };
  await mount(<Schedules connections={[connection]} />, (url, method) => {
    if (url === "/api/schedules") return { hosts: [{ connectionId: connection.id, connectionName: connection.name, online: true, schedules: [editable] }] };
    if (url.endsWith("/catalog")) return { providers: [], projects: [] };
    if (url.endsWith("/logs")) return { runs: [] };
    if (method === "GET") return { schedule: editable };
    throw new Error(`Unexpected ${method} ${url}`);
  });
  await click(document.querySelector<HTMLButtonElement>("[data-schedule-id]") ?? undefined);
  await click(button("Run now"));
  expect(dialog().querySelector(".dialog-title")?.textContent).toBe("Run now");
  expect(dialog().textContent).toContain("This runs the schedule once now on the selected Paseo host and does not change its cadence.");
  expect(dialog().textContent).toContain("If a maximum run count is set, this run counts toward it; once that count is used up, it no longer runs on a schedule.");
  expect(dialog().textContent).toContain("Host: Live host");
  expect(dialog().textContent).toContain("Schedule: Morning (sch_morning)");
  await choose("zh-CN");
  expect(dialog().textContent).toContain("立即触发该任务执行一次，不修改定时触发规则");
  expect(dialog().textContent).toContain("如已设置最大运行次数，本次执行会占用一次；用完后不再定时触发");
  expect(dialog().getAttribute("lang")).toBeNull();
  await choose("en");
  await click(button("Cancel", dialog()));
  await click(button("Delete"));
  expect(dialog().querySelector(".dialog-title")?.textContent).toBe("Delete schedule");
  expect(dialog().textContent).toContain("This deletes the schedule from the selected Paseo host. It cannot be restored.");
  await click(button("Cancel", dialog()));
  await click(button("Edit"));
  expect(dialog().textContent).toContain("Changes are written directly to that Paseo host. Folio MCP is not injected.");
  setValue(dialog().querySelector<HTMLTextAreaElement>('[aria-label="Replacement prompt"]')!, "keep [redacted]");
  await submit(dialog());
  expect(dialog().textContent).toContain("The replacement prompt cannot include the redaction placeholder [redacted].");
  await choose("zh-CN");
  expect(dialog().textContent).toContain("替换提示词不能包含脱敏占位符 [redacted]");
});
