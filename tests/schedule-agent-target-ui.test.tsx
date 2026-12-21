// @vitest-environment happy-dom
import { act, createElement, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { Schedules } from "../client/src/views/schedules.js";
import type { AgentViewDto, ConnectionDto } from "../shared/dto/connection.js";
import type { ScheduleDetailDto, ScheduleSummaryDto } from "../shared/dto/schedules.js";

let root: Root | undefined;

beforeEach(() => vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true));

afterEach(async () => {
  await act(async () => root?.unmount());
  root = undefined;
  document.body.replaceChildren();
  vi.unstubAllGlobals();
});

const now = "2026-12-07T00:00:00.000Z";
const activeId = "11111111-1111-4111-8111-111111111111";
const newerId = "22222222-2222-4222-8222-222222222222";
const resumableId = "33333333-3333-4333-8333-333333333333";
const otherId = "44444444-4444-4444-8444-444444444444";
const missingId = "55555555-5555-4555-8555-555555555555";
const staleId = "66666666-6666-4666-8666-666666666666";

function agent(patch: Partial<AgentViewDto> & Pick<AgentViewDto, "id" | "title" | "updatedAt">): AgentViewDto {
  return {
    provider: "omp",
    model: "grok",
    cwd: "/work/app",
    status: "idle",
    activeTurn: null,
    pendingPermissions: [],
    attentionReason: null,
    requiresAttention: false,
    lastError: null,
    archivedAt: null,
    background: false,
    workspaceId: "ws_1",
    snapshot: "live",
    execution: "idle",
    label: patch.title ?? patch.id,
    ...patch,
  };
}

function connection(patch: Partial<ConnectionDto> & Pick<ConnectionDto, "id" | "name" | "freshness" | "agents">): ConnectionDto {
  return {
    url: "ws://127.0.0.1:6767/ws",
    transport: "direct",
    place: "本机",
    hasPassword: false,
    hasRelayKey: false,
    watchEnabled: true,
    injectFolioMcp: false, systemPrompt: "",
    connection: patch.freshness === "live" ? "connected" : "disconnected",
    subscription: "healthy",
    observedAt: now,
    retrying: false,
    nextRetryAt: null,
    retryAttempt: 0,
    lastError: null,
    compatWarning: null,
    modelCatalog: null,
    ...patch,
  };
}

const liveAgents = [
  agent({ id: activeId, title: "早会会话", updatedAt: "2026-12-01T00:00:00.000Z", status: "idle" }),
  agent({ id: newerId, title: "较新会话", updatedAt: "2026-12-06T00:00:00.000Z", status: "running", cwd: "/work/newer" }),
  agent({ id: resumableId, title: "可续会话", updatedAt: "2026-12-03T00:00:00.000Z", status: "closed", resumable: true }),
  agent({ id: "archived", title: "已归档会话", updatedAt: "2026-12-07T00:00:00.000Z", archivedAt: now }),
  agent({ id: "dead", title: "不可续会话", updatedAt: "2026-12-07T00:00:00.000Z", status: "closed", resumable: false }),
];

const hostA = connection({ id: "host_a", name: "甲机", freshness: "live", agents: liveAgents });
const hostB = connection({
  id: "host_b",
  name: "乙机",
  freshness: "live",
  agents: [agent({ id: otherId, title: "乙机会话", updatedAt: now })],
});
const staleHost = connection({
  id: "host_stale",
  name: "丙机",
  freshness: "stale",
  agents: [agent({ id: staleId, title: "陈旧标题不应出现", updatedAt: now, snapshot: "stale" })],
});

function schedule(patch: Partial<ScheduleSummaryDto> & Pick<ScheduleSummaryDto, "id" | "connectionId" | "connectionName" | "target">): ScheduleDetailDto {
  return {
    name: patch.id,
    prompt: "检查提示",
    promptRedacted: false,
    cadence: { type: "cron", expression: "0 9 * * *", timezone: "Asia/Shanghai" },
    status: "active",
    createdAt: now,
    updatedAt: now,
    nextRunAt: null,
    lastRunAt: null,
    pausedAt: null,
    expiresAt: null,
    maxRuns: null,
    runs: [],
    ...patch,
  };
}

const matched = schedule({ id: "sch_matched", connectionId: hostA.id, connectionName: hostA.name, name: "早会", target: { type: "agent", agentId: newerId } });
const missing = schedule({ id: "sch_missing", connectionId: hostA.id, connectionName: hostA.name, name: "失踪", target: { type: "agent", agentId: missingId } });
const stale = schedule({ id: "sch_stale", connectionId: staleHost.id, connectionName: staleHost.name, name: "陈旧", target: { type: "agent", agentId: staleId } });
const created = schedule({
  id: "sch_new",
  connectionId: hostA.id,
  connectionName: hostA.name,
  name: "新建",
  target: { type: "new-agent", config: { provider: "omp", model: "grok", cwd: "/work/app" } },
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

function agentOptions() {
  return [...dialog().querySelectorAll<HTMLButtonElement>("[data-agent-id]")];
}

function agentOption(id: string) {
  const found = agentOptions().find((node) => node.dataset.agentId === id);
  expect(found).toBeDefined();
  return found!;
}

async function click(target: HTMLButtonElement | undefined) {
  expect(target).toBeDefined();
  await act(async () => target!.click());
}

function setControl(element: HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement, value: string) {
  const prototype = Object.getPrototypeOf(element) as object;
  const descriptor = Object.getOwnPropertyDescriptor(prototype, "value");
  descriptor?.set?.call(element, value);
  element.dispatchEvent(new Event("input", { bubbles: true }));
  element.dispatchEvent(new Event("change", { bubbles: true }));
}

const dialog = () => document.querySelector('[role="dialog"]')!;

function stubSchedules(schedules: ScheduleDetailDto[], onWrite?: (body: unknown) => Response) {
  vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
    if (url === "/api/schedules") {
      return Response.json({
        hosts: [hostA, hostB, staleHost].map((item) => ({
          connectionId: item.id,
          connectionName: item.name,
          online: item.freshness === "live",
          error: null,
          schedules: schedules.filter((schedule) => schedule.connectionId === item.id),
        })),
      });
    }
    if (typeof url === "string" && url.endsWith("/catalog")) return Response.json({ providers: [], projects: [] });
    const detail = schedules.find((item) => url === `/api/connections/${item.connectionId}/schedules/${item.id}`);
    if (detail && (!init?.method || init.method === "GET")) return Response.json({ schedule: detail });
    if (typeof url === "string" && url.endsWith("/logs")) return Response.json({ runs: [] });
    if (init?.method === "POST" && typeof url === "string" && url.endsWith("/schedules")) {
      return onWrite ? onWrite(JSON.parse(String(init.body))) : Response.json({ schedule: matched }, { status: 201 });
    }
    throw new Error(`Unexpected request: ${url}`);
  });
}

it("keeps new-agent as the default and creates a schedule for a selected existing session", async () => {
  const writes: unknown[] = [];
  stubSchedules([matched], (body) => {
    writes.push(body);
    return Response.json({ error: { code: "target_agent_not_found", message: "该宿主机上不存在此 Agent，未创建定时任务。" } }, { status: 404 });
  });
  await mount(createElement(Schedules, { connections: [hostA, hostB] }));
  await click(button("+ 新建定时任务"));
  expect(dialog().textContent).toContain("定时触发时会在宿主机新建独立 Agent 会话，不会注入 Folio MCP。");
  expect(dialog().textContent).not.toContain("发往所选已有 Agent 会话");
  expect(dialog().textContent).not.toMatch(/new-agent|maxRuns|expiresAt|agentId/);
  expect(dialog().querySelector('[aria-label="模型"]')).not.toBeNull();

  setControl(dialog().querySelector<HTMLSelectElement>('[aria-label="定时任务目标"]')!, "agent");
  await act(async () => {});
  expect(dialog().textContent).toContain("定时触发时会把提示词发往所选已有 Agent 会话，不会注入 Folio MCP。");
  expect(dialog().querySelector('[aria-label="模型"]')).toBeNull();
  expect(dialog().textContent).not.toContain("已归档会话");
  expect(dialog().textContent).not.toContain("不可续会话");
  const options = agentOptions();
  expect(options.map((item) => item.textContent)).toEqual([
    expect.stringContaining("较新会话"),
    expect.stringContaining("可续会话"),
    expect.stringContaining("早会会话"),
  ]);
  expect(options[0]?.textContent).toContain("/work/newer");
  expect(options[0]?.textContent).toContain("运行中");
  expect(options[1]?.textContent).toContain("已关闭");
  expect(dialog().textContent).not.toContain("乙机会话");

  await click(agentOption(newerId));
  expect(dialog().querySelector<HTMLInputElement>('[aria-label="会话标识"]')!.value).toBe("");
  expect(dialog().textContent).toContain("已选会话");
  expect(dialog().textContent).toContain("/work/newer");
  expect(dialog().textContent).toContain("运行中");
  setControl(dialog().querySelector<HTMLTextAreaElement>("textarea")!, "发给这个会话");
  setControl(dialog().querySelector<HTMLInputElement>('input[placeholder="0 9 * * *"]')!, "0 9 * * *");
  await click(button("保存", dialog()));
  expect(writes).toEqual([expect.objectContaining({
    prompt: "发给这个会话",
    target: { type: "agent", agentId: newerId },
  })]);
  expect(JSON.stringify(writes[0])).not.toMatch(/provider|cwd|mcpServers/);
});

it("keeps the chosen session when the manual id is cleared, and hides cached sessions while the snapshot is stale", async () => {
  const writes: unknown[] = [];
  const cached = connection({
    id: "host_cached",
    name: "缓存机",
    freshness: "stale",
    connection: "connected",
    agents: [
      agent({ id: "cached-1", title: "缓存早会", updatedAt: now, cwd: "/cache/morning", status: "idle" }),
      agent({ id: "cached-2", title: "缓存午会", updatedAt: now, cwd: "/cache/noon", status: "running" }),
    ],
  });
  const twinA = "77777777-7777-4777-8777-777777777777";
  const twinB = "88888888-8888-4888-8888-888888888888";
  const twins = connection({
    id: "host_twins",
    name: "同名机",
    freshness: "live",
    agents: [
      agent({ id: twinA, title: "同名会话", updatedAt: "2026-12-06T00:00:00.000Z", cwd: "/work/alpha", status: "idle" }),
      agent({ id: twinB, title: "同名会话", updatedAt: "2026-12-05T00:00:00.000Z", cwd: "/work/beta", status: "closed", resumable: true }),
    ],
  });
  stubSchedules([], (body) => {
    writes.push(body);
    return Response.json({ error: { code: "target_agent_not_found", message: "该宿主机上不存在此 Agent，未创建定时任务。" } }, { status: 404 });
  });
  await mount(createElement(Schedules, { connections: [cached] }));
  await click(button("+ 新建定时任务"));
  setControl(dialog().querySelector<HTMLSelectElement>('[aria-label="定时任务目标"]')!, "agent");
  await act(async () => {});
  expect(dialog().textContent).toContain("不是实时");
  expect(dialog().textContent).not.toContain("缓存早会");
  expect(dialog().textContent).not.toContain("缓存午会");
  expect(dialog().textContent).not.toContain("/cache/morning");
  expect(agentOptions()).toHaveLength(0);
  setControl(dialog().querySelector<HTMLInputElement>('[aria-label="会话标识"]')!, activeId);
  setControl(dialog().querySelector<HTMLTextAreaElement>("textarea")!, "手填核验");
  setControl(dialog().querySelector<HTMLInputElement>('input[placeholder="0 9 * * *"]')!, "0 9 * * *");
  await click(button("保存", dialog()));
  expect(writes.at(-1)).toMatchObject({ target: { type: "agent", agentId: activeId } });

  await act(async () => root?.unmount());
  document.body.replaceChildren();
  await mount(createElement(Schedules, { connections: [twins] }));
  await click(button("+ 新建定时任务"));
  setControl(dialog().querySelector<HTMLSelectElement>('[aria-label="定时任务目标"]')!, "agent");
  await act(async () => {});
  const rows = agentOptions();
  expect(rows).toHaveLength(2);
  expect(rows[0]?.textContent).toContain("/work/alpha");
  expect(rows[0]?.textContent).toContain("空闲");
  expect(rows[1]?.textContent).toContain("/work/beta");
  expect(rows[1]?.textContent).toContain("已关闭");
  await click(agentOption(twinA));
  const manual = dialog().querySelector<HTMLInputElement>('[aria-label="会话标识"]')!;
  expect(manual.value).toBe("");
  setControl(manual, "99999999-9999-4999-8999-999999999999");
  setControl(manual, "");
  expect(agentOption(twinA).getAttribute("aria-selected")).toBe("true");
  expect(dialog().textContent).toContain("/work/alpha");
  expect(dialog().textContent).toContain("空闲");
  setControl(dialog().querySelector<HTMLTextAreaElement>("textarea")!, "留下选择");
  setControl(dialog().querySelector<HTMLInputElement>('input[placeholder="0 9 * * *"]')!, "0 9 * * *");
  await click(button("保存", dialog()));
  expect(writes.at(-1)).toMatchObject({ target: { type: "agent", agentId: twinA } });
});

it("shows the session that will be saved when the filter hides it", async () => {
  const writes: unknown[] = [];
  stubSchedules([], (body) => {
    writes.push(body);
    return Response.json({ error: { code: "target_agent_not_found", message: "该宿主机上不存在此 Agent，未创建定时任务。" } }, { status: 404 });
  });
  await mount(createElement(Schedules, { connections: [hostA] }));
  await click(button("+ 新建定时任务"));
  setControl(dialog().querySelector<HTMLSelectElement>('[aria-label="定时任务目标"]')!, "agent");
  await act(async () => {});
  await click(agentOption(newerId));
  const filter = dialog().querySelector<HTMLInputElement>('[aria-label="筛选会话"]')!;
  setControl(filter, "没有这个会话");
  await act(async () => {});
  expect(agentOptions()).toHaveLength(0);
  expect(dialog().textContent).toContain("没有可选的已有会话");
  expect(dialog().querySelector<HTMLInputElement>('[aria-label="会话标识"]')!.value).toBe("");
  expect(dialog().textContent).toContain("已选会话");
  expect(dialog().textContent).toContain("/work/newer");
  expect(dialog().textContent).toContain("运行中");
  expect(dialog().querySelector("[data-effective-target]")?.getAttribute("data-effective-target")).toBe(newerId);
  setControl(dialog().querySelector<HTMLTextAreaElement>("textarea")!, "筛选后仍提交可见目标");
  setControl(dialog().querySelector<HTMLInputElement>('input[placeholder="0 9 * * *"]')!, "0 9 * * *");
  await click(button("保存", dialog()));
  expect(writes.at(-1)).toMatchObject({ target: { type: "agent", agentId: newerId } });

  setControl(filter, "早会");
  await act(async () => {});
  expect(agentOptions().map((item) => item.dataset.agentId)).toEqual([activeId]);
  expect(dialog().querySelector("[data-effective-target]")?.getAttribute("data-effective-target")).toBe(newerId);
  expect(dialog().textContent).toContain("/work/newer");
  await click(button("保存", dialog()));
  expect(writes.at(-1)).toMatchObject({ target: { type: "agent", agentId: newerId } });

  const typed = "99999999-9999-4999-8999-999999999999";
  setControl(dialog().querySelector<HTMLInputElement>('[aria-label="会话标识"]')!, typed);
  await act(async () => {});
  expect(dialog().querySelector("[data-effective-target]")?.getAttribute("data-effective-target")).toBe(typed);
  expect(dialog().textContent).toContain(typed);
  await click(button("保存", dialog()));
  expect(writes.at(-1)).toMatchObject({ target: { type: "agent", agentId: typed } });
});

it("clears the selected agent when the host changes and keeps the form after a rejected save", async () => {
  stubSchedules([matched], () => Response.json({ error: { code: "target_agent_not_found", message: "该宿主机上不存在此 Agent，未创建定时任务。" } }, { status: 404 }));
  await mount(createElement(Schedules, { connections: [hostA, hostB] }));
  await click(button("+ 新建定时任务"));
  setControl(dialog().querySelector<HTMLSelectElement>('[aria-label="定时任务目标"]')!, "agent");
  await act(async () => {});
  await click(agentOption(newerId));
  setControl(dialog().querySelector<HTMLSelectElement>('[aria-label="目标宿主机"]')!, hostB.id);
  await act(async () => {});
  expect(dialog().querySelector<HTMLInputElement>('[aria-label="会话标识"]')!.value).toBe("");
  expect(dialog().textContent).toContain("乙机会话");
  expect(dialog().textContent).not.toContain("较新会话");

  await click(agentOption(otherId));
  setControl(dialog().querySelector<HTMLTextAreaElement>("textarea")!, "保留下来的提示");
  setControl(dialog().querySelector<HTMLInputElement>('input[placeholder="0 9 * * *"]')!, "15 8 * * *");
  await click(button("保存", dialog()));
  expect(dialog().textContent).toContain("该宿主机上不存在此 Agent，未创建定时任务。");
  expect(dialog().textContent).toContain("发往所选已有 Agent 会话");
  expect(dialog().querySelector<HTMLTextAreaElement>("textarea")!.value).toBe("保留下来的提示");
  expect(dialog().querySelector<HTMLSelectElement>('[aria-label="定时任务目标"]')!.value).toBe("agent");
  expect(dialog().querySelector<HTMLInputElement>('[aria-label="会话标识"]')!.value).toBe("");
  expect(agentOption(otherId).getAttribute("aria-selected")).toBe("true");
});

it("shows the existing session in the list and detail, including a non-destructive miss", async () => {
  stubSchedules([matched, missing, stale, created]);
  await mount(createElement(Schedules, { connections: [hostA, staleHost] }));
  expect(document.body.textContent).toContain("已有会话 · 较新会话");
  expect(document.body.textContent).toContain("新建会话");
  expect(document.body.textContent).not.toContain("陈旧标题不应出现");
  expect(document.querySelector('[data-schedule-id="sch_stale"]')?.textContent).toContain("已有会话 · 66666666");
  expect(document.querySelector('[data-schedule-id="sch_missing"]')?.textContent).toContain("已有会话 · 55555555");

  await click(document.querySelector<HTMLButtonElement>('[data-schedule-id="sch_matched"]') ?? undefined);
  expect(document.body.textContent).toContain("已有 Agent 会话");
  expect(document.body.textContent).toContain(newerId);
  expect(document.body.textContent).toContain("较新会话");
  expect(document.body.textContent).toContain("/work/newer");
  expect(document.body.textContent).not.toContain("当前在线会话列表中未找到该 Agent");

  await click(document.querySelector<HTMLButtonElement>('[data-schedule-id="sch_missing"]') ?? undefined);
  expect(document.body.textContent).toContain(missingId);
  expect(document.body.textContent).toContain("当前在线会话列表中未找到该 Agent，可能已归档或已删除");

  await click(document.querySelector<HTMLButtonElement>('[data-schedule-id="sch_stale"]') ?? undefined);
  expect(document.body.textContent).toContain(`已有 Agent 会话 · ${staleId}`);
  expect(document.body.textContent).not.toContain("当前在线会话列表中未找到该 Agent");
  expect(document.body.textContent).not.toContain("陈旧标题不应出现");

  await click(button("编辑"));
  expect(dialog().textContent).toContain("此定时任务指向已有 Agent 会话，仅可修改名称、提示词、Cron 与限制");
  expect(dialog().textContent).toContain(`当前会话：已有 Agent 会话 · ${staleId}`);
  expect(dialog().querySelector('[aria-label="模型"]')).toBeNull();
  expect(dialog().querySelector('[aria-label="定时任务目标"]')).toBeNull();
});
