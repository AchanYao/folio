// @vitest-environment happy-dom
import { act, createElement, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { Events } from "../client/src/views/events.js";
import { Schedules } from "../client/src/views/schedules.js";
import type { EventSourceDto } from "../shared/dto/events.js";
import type { HostSchedulesDto, ScheduleDetailDto } from "../shared/dto/schedules.js";

let root: Root | undefined;

beforeEach(() => vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true));

afterEach(async () => {
  await act(async () => root?.unmount());
  root = undefined;
  document.body.replaceChildren();
  vi.unstubAllGlobals();
});

async function mount(view: ReactNode) {
  const host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
  await act(async () => root?.render(view));
}

function button(label: string, scope: ParentNode = document) {
  return [...scope.querySelectorAll("button")].find((node) => node.textContent?.trim() === label);
}

async function click(target: HTMLButtonElement | undefined) {
  expect(target).toBeDefined();
  await act(async () => target!.click());
}

const now = "2026-01-01T00:00:00.000Z";
const dialog = () => document.querySelector('[role="dialog"]')!;
const source: EventSourceDto = {
  id: "src_preview", name: "预览事件源", sourceType: "github", enabled: true, hasWebhookSecret: true,
  defaultProjectId: null, defaultTemplateId: null, autoStart: false, routingRules: [], createdAt: now, updatedAt: now,
};
const hook = `${window.location.origin}/api/hooks/events/${source.id}`;

function setInput(input: HTMLInputElement, value: string) {
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
  input.dispatchEvent(new Event("input", { bubbles: true }));
}

function expectReveal(secret: string) {
  expect(dialog().querySelector("h2")?.textContent).toBe("Webhook 密钥只显示这一次");
  expect(dialog().textContent).toContain("请现在复制密钥");
  expect(dialog().textContent).toContain("关闭后密钥不再回显，Webhook 地址可随时在事件源详情查看。");
  expect(dialog().textContent).toContain(`Webhook 地址：${hook}`);
  expect(dialog().textContent).toContain(`Webhook 密钥：${secret}`);
}

it("creates the Webhook secret automatically, reveals only the secret once and keeps the address", async () => {
  const create = vi.fn<(body: unknown) => Response>(() => Response.json({ source, webhookSecret: "whs_created" }));
  vi.stubGlobal("fetch", async (path: string, init?: RequestInit) => {
    if (path === "/api/event-sources" && init?.method === "POST") return create(JSON.parse(init.body as string));
    if (path === "/api/event-sources") return Response.json({ sources: create.mock.calls.length ? [source] : [] });
    if (path === "/api/events?limit=50") return Response.json({ events: [] });
    if (path === "/api/templates") return Response.json({ templates: [] });
    throw new Error(`Unexpected request: ${path}`);
  });
  await mount(createElement(Events, { projects: [], onOpenTask: () => {} }));
  expect(document.querySelector(".page-head p")).toBeNull();
  expect(document.body.textContent).not.toContain("密钥只在生成时完整显示一次");
  await click(button("新建事件源"));
  expect(document.querySelector("form")?.textContent).not.toMatch(/Webhook 密钥|显示一次/);
  await act(async () => setInput(document.querySelector("form input[required]")!, source.name));
  await click(button("新增规则"));
  expect(document.body.textContent).toContain("需至少填写一条条件；多值项请逐条添加（含逗号的内容不会被自动拆分）。");
  await click(button("创建事件源"));
  expect(create).not.toHaveBeenCalled();
  expect(document.body.textContent).toContain("未填写匹配条件。请至少添加一条条件，或勾选「无条件兜底匹配（Catch-all）」。");
  await act(async () => document.querySelector<HTMLInputElement>(".stage-box input[type=checkbox]")!.click());
  expect(document.body.textContent).toContain("匹配所有入站事件，忽略下方条件。");
  await click(button("创建事件源"));
  expect(create).toHaveBeenCalledExactlyOnceWith({
    name: source.name, sourceType: "generic", enabled: true, defaultProjectId: null, defaultTemplateId: null, autoStart: false,
    routingRules: [{ action: "create_or_update" }],
  });
  expectReveal("whs_created");
  await act(async () => document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })));
  expect(document.querySelector('[role="dialog"]')).toBeNull();
  expect(document.body.textContent).not.toContain("whs_created");
  expect(document.body.textContent).toContain(hook);
  await click(button("编辑事件源"));
  expect(button("重新生成密钥")?.parentElement?.textContent).toContain(hook);
  const confirm = vi.fn(() => false);
  vi.stubGlobal("confirm", confirm);
  await click(button("删除"));
  expect(confirm).toHaveBeenCalledExactlyOnceWith(`确定删除事件源「${source.name}」吗？删除后该 Webhook 地址将失效，无法撤销。`);
  await click(button("取消"));
  await click(button("手动模拟投递"));
  for (const label of ["自定义类型（仅选自定义时填写）", "投递号（选填）", "优先级（选填）", "附加 payload（JSON 对象，选填）"]) {
    expect(document.body.textContent).toContain(label);
  }
});

it("keeps key rotation with the Webhook information, apart from form submission", async () => {
  const failed = Promise.withResolvers<Response>();
  const patch = vi.fn<() => Promise<Response>>()
    .mockReturnValueOnce(failed.promise)
    .mockResolvedValueOnce(Response.json({ source, webhookSecret: "whs_preview" }));
  vi.stubGlobal("fetch", async (path: string, init?: RequestInit) => {
    if (path === `/api/event-sources/${source.id}` && init?.method === "PATCH") return patch();
    if (path === "/api/event-sources") return Response.json({ sources: [source] });
    if (path === "/api/events?limit=50") return Response.json({ events: [] });
    if (path === "/api/templates") return Response.json({ templates: [] });
    throw new Error(`Unexpected request: ${path}`);
  });
  const rotate = () => button("重新生成密钥");
  await mount(createElement(Events, { projects: [], onOpenTask: () => {} }));
  expect(rotate()).toBeUndefined();
  await click(button("新建事件源"));
  expect(rotate()).toBeUndefined();
  await click(button("取消"));
  await click(button("编辑事件源"));
  expect(button("保存事件源")?.parentElement?.contains(rotate()!)).toBe(false);
  expect(rotate()?.parentElement?.textContent).toContain("Webhook");

  await click(rotate());
  expect(rotate()?.closest("fieldset")?.disabled).toBe(true);
  await click(rotate());
  expect(patch).toHaveBeenCalledTimes(1);
  await act(async () => failed.resolve(Response.json({ error: { message: "生成失败" } }, { status: 500 })));
  expect(document.body.textContent).toContain("生成失败");
  expect(document.querySelector('[role="dialog"]')).toBeNull();
  expect(rotate()?.closest("fieldset")?.disabled).toBe(false);
  await click(rotate());
  expectReveal("whs_preview");
  await act(async () => document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })));
  expect(document.querySelector('[role="dialog"]')).toBeNull();
  expect(document.body.textContent).not.toContain("whs_preview");
  expect(rotate()?.parentElement?.textContent).toContain(hook);
  await click(button("取消"));
  expect(document.body.textContent).toContain(hook);
});

const online: HostSchedulesDto = {
  connectionId: "host_online", connectionName: "在线宿主机", online: true, error: null, schedules: [],
};
const offline: HostSchedulesDto = {
  connectionId: "host_offline", connectionName: "离线宿主机", online: false, error: null, schedules: [],
};

it.each([
  { state: "all offline", hosts: [offline] },
  { state: "partially offline", hosts: [online, { ...offline, error: "Paseo raw error · 原文" }] },
  { state: "all online", hosts: [online] },
])("distinguishes an empty schedule list when hosts are $state", async ({ hosts }) => {
  vi.stubGlobal("fetch", async () => Response.json({ hosts }));
  await mount(createElement(Schedules, { connections: [] }));
  const text = document.body.textContent;
  expect(text).not.toMatch(/定时任务保存在各台|不会注入 Folio MCP/);
  expect(text).toContain("选择列表中的定时任务查看配置和运行日志。");
  const problem = hosts.find((host) => !host.online);
  if (problem) {
    expect(text).toContain(`${problem.connectionName}：${problem.error ?? "未能读取定时任务列表。"}`);
    expect(text).toContain("上方宿主机未能返回列表，不代表没有定时任务。");
    expect(text).not.toContain("还没有定时任务。");
  } else {
    expect(text).toContain("还没有定时任务。");
    expect(text).not.toContain("未能返回列表");
  }
});

it("reports a failed schedule list and can refresh without losing the raw error", async () => {
  const raw = "Schedule list failed · 原文";
  vi.stubGlobal("fetch", vi.fn().mockResolvedValueOnce(Response.json({ error: { message: raw } }, { status: 500 }))
    .mockResolvedValueOnce(Response.json({ hosts: [online] })));
  await mount(createElement(Schedules, { connections: [] }));
  expect(document.body.textContent).toContain("定时任务列表读取失败。可点击「刷新」重试。");
  expect(document.querySelector(".note.bad")?.textContent).toBe(raw);
  expect(document.body.textContent).not.toContain("还没有定时任务。");
  await click(button("刷新"));
  expect(document.body.textContent).toContain("还没有定时任务。");
  expect(document.body.textContent).not.toContain("定时任务列表读取失败");
});

const schedule: ScheduleDetailDto = {
  id: "sch_preview", connectionId: "host_preview", connectionName: "预览宿主机", name: "示例调度", prompt: "检查 · Original Prompt",
  promptRedacted: false, cadence: { type: "every", everyMs: 60_000 }, target: { type: "agent", agentId: "preview" },
  status: "active", createdAt: now, updatedAt: now, nextRunAt: null, lastRunAt: null, pausedAt: null, expiresAt: null, maxRuns: null, runs: [],
};
const path = `/api/connections/${schedule.connectionId}/schedules/${schedule.id}`;
const scheduleHosts = { hosts: [{ ...online, connectionId: schedule.connectionId, connectionName: schedule.connectionName, schedules: [schedule] }] };
const scheduleRow = () => document.querySelector<HTMLButtonElement>(`[data-schedule-id="${schedule.id}"]`) ?? undefined;

it("distinguishes loading, failed and empty schedule logs, and shows the summary when details fail", async () => {
  const detail = Promise.withResolvers<Response>();
  const logs = Promise.withResolvers<Response>();
  const fail = (message: string) => Response.json({ error: { message } }, { status: 500 });
  const getDetail = vi.fn().mockReturnValueOnce(detail.promise).mockResolvedValueOnce(Response.json({ schedule }));
  const getLogs = vi.fn().mockReturnValueOnce(logs.promise).mockResolvedValueOnce(Response.json({ runs: [] }));
  vi.stubGlobal("fetch", async (url: string) => {
    if (url === "/api/schedules") return Response.json(scheduleHosts);
    if (url === path) return getDetail();
    if (url === `${path}/logs`) return getLogs();
    throw new Error(`Unexpected request: ${url}`);
  });
  await mount(createElement(Schedules, { connections: [] }));
  await click(scheduleRow());
  expect(document.body.textContent).toContain("正在读取运行日志…");
  await act(async () => {
    detail.resolve(fail("Paseo detail error · 原文"));
    logs.resolve(fail("Paseo log error · 原文"));
  });
  expect(document.body.textContent).toContain("详情读取失败，当前仅显示列表摘要。 Paseo detail error · 原文");
  expect(document.body.textContent).toContain("运行日志读取失败。可点击「刷新日志」重试。 Paseo log error · 原文");
  expect(document.body.textContent).toContain(schedule.prompt);
  expect(document.body.textContent).toContain("尚未运行");
  await click(button("刷新日志"));
  expect(document.body.textContent).toContain("暂无运行日志。");
  expect(document.body.textContent).not.toContain("读取失败");
});

it("describes schedule creation separately from editing without exposing internal field names", async () => {
  vi.stubGlobal("fetch", async (url: string) => {
    if (url === "/api/schedules") return Response.json(scheduleHosts);
    if (url === path) return Response.json({ schedule });
    if (url === `${path}/logs`) return Response.json({ runs: [] });
    throw new Error(`Unexpected request: ${url}`);
  });
  await mount(createElement(Schedules, { connections: [] }));
  await click(button("+ 新建定时任务"));
  expect(dialog().textContent).toContain("定时触发时会在宿主机新建独立 Agent 会话，不会注入 Folio MCP。");
  expect(dialog().textContent).toContain("最大运行次数");
  expect(dialog().textContent).toContain("过期时间");
  expect(dialog().textContent).not.toMatch(/new-agent|maxRuns|expiresAt/);
  await click(button("取消", dialog()));
  await click(scheduleRow());
  await click(button("编辑"));
  expect(dialog().textContent).toContain("修改会直接写入所在 Paseo 宿主机，不会注入 Folio MCP。");
  expect(dialog().textContent).not.toContain("只创建");
});

it.each([1, null])("explains the effect of running a schedule now (maxRuns=%s)", async (maxRuns) => {
  const task = { ...schedule, cadence: { type: "cron" as const, expression: "0 9 * * *" }, maxRuns };
  const write = vi.fn();
  vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
    if (url === "/api/schedules") return Response.json({ hosts: [{ ...scheduleHosts.hosts[0], schedules: [task] }] });
    if (url === path) return Response.json({ schedule: task });
    if (url === `${path}/logs`) return Response.json({ runs: [] });
    if (url === `${path}/run-once` && init?.method === "POST") {
      write(init.body);
      return Response.json({ schedule: task, triggered: true, run: null });
    }
    throw new Error(`Unexpected request: ${url}`);
  });
  await mount(createElement(Schedules, { connections: [] }));
  await click(scheduleRow());
  expect(document.body.textContent).not.toMatch(/不会注入 Folio MCP|用完后不再定时触发/);
  await click(button("立即运行"));
  expect(dialog().textContent).toContain(schedule.connectionName);
  expect(dialog().textContent).toContain(schedule.name);
  expect(dialog().textContent).toContain("立即触发该任务执行一次，不修改定时触发规则");
  expect(dialog().textContent).toContain("如已设置最大运行次数，本次执行会占用一次；用完后不再定时触发");
  expect(dialog().textContent).not.toContain("不影响原有定时计划");
  await click(button("取消", dialog()));
  expect(write).not.toHaveBeenCalled();
  await click(button("立即运行"));
  await click(button("确认运行", dialog()));
  expect(write).toHaveBeenCalledExactlyOnceWith("{}");
});

it("keeps host and MCP guidance inside the schedule forms", async () => {
  vi.stubGlobal("fetch", async (url: string) => {
    if (url === "/api/schedules") return Response.json(scheduleHosts);
    if (url === path) return Response.json({ schedule });
    if (url === `${path}/logs`) return Response.json({ runs: [] });
    throw new Error(`Unexpected request: ${url}`);
  });
  await mount(createElement(Schedules, { connections: [] }));
  await click(button("+ 新建定时任务"));
  expect(dialog().textContent).toMatch(/写入.*宿主机.*不会注入 Folio MCP/);
  await click(button("取消", dialog()));
  await click(scheduleRow());
  await click(button("编辑"));
  expect(dialog().textContent).toMatch(/写入.*宿主机.*不会注入 Folio MCP/);
  await click(button("取消", dialog()));
  expect(document.body.textContent).not.toContain("不会注入 Folio MCP");
});

it("keeps schedule deletion behind confirmation and disables it during a write", async () => {
  const write = vi.fn();
  const denied = Promise.withResolvers<Response>();
  vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
    if (init?.method && init.method !== "GET") { write(url, init.method); return denied.promise; }
    if (url === "/api/schedules") return Response.json(scheduleHosts);
    if (url === path) return Response.json({ schedule });
    if (url === `${path}/logs`) return Response.json({ runs: [] });
    throw new Error(`Unexpected request: ${url}`);
  });
  await mount(createElement(Schedules, { connections: [] }));
  expect(button("删除")).toBeUndefined();
  await click(scheduleRow());
  await click(button("删除"));
  expect(document.querySelector('[role="dialog"]')?.textContent).toContain(schedule.connectionName);
  expect(dialog().textContent).toContain("将从所选 Paseo 宿主机删除该定时任务，删除后无法恢复。");
  expect(dialog().textContent).toContain(schedule.name);
  expect(write).not.toHaveBeenCalled();
  await click(button("确认删除"));
  expect(button("确认删除")?.disabled).toBe(true);
  expect(button("删除")?.disabled).toBe(true);
  expect(write).toHaveBeenCalledExactlyOnceWith(path, "DELETE");
  await act(async () => denied.resolve(Response.json({ error: { message: "删除失败" } }, { status: 500 })));
  expect(document.body.textContent).toContain("删除失败");
  expect(button("确认删除")?.disabled).toBe(false);
});
