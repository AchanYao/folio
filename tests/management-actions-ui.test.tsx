// @vitest-environment happy-dom
import { act, createElement, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { Events } from "../client/src/views/events.js";
import { Schedules } from "../client/src/views/schedules.js";
import type { EventSourceDto, ScheduleDetailDto } from "../shared/types.js";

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

it("keeps key rotation with the Webhook information, apart from form submission", async () => {
  const source: EventSourceDto = {
    id: "src_preview", name: "预览事件源", sourceType: "github", enabled: true, hasWebhookSecret: true,
    defaultProjectId: null, defaultTemplateId: null, autoStart: false, routingRules: [], createdAt: now, updatedAt: now,
  };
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
  const reveal = document.querySelector('[role="dialog"]');
  expect(reveal?.textContent).toContain("Webhook 只显示这一次");
  expect(reveal?.textContent).toContain("whs_preview");
  await act(async () => document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })));
  expect(document.body.textContent).not.toContain("whs_preview");
});

it("keeps schedule delete and run-once behind separate confirmations and disables deletion during a write", async () => {
  const schedule: ScheduleDetailDto = {
    id: "sch_preview", connectionId: "host_preview", connectionName: "预览宿主机", name: "示例调度", prompt: "检查",
    promptRedacted: false, cadence: { type: "every", everyMs: 60_000 }, target: { type: "agent", agentId: "preview" },
    status: "active", createdAt: now, updatedAt: now, nextRunAt: null, lastRunAt: null, pausedAt: null, expiresAt: null, maxRuns: null, runs: [],
  };
  const path = `/api/connections/${schedule.connectionId}/schedules/${schedule.id}`;
  const write = vi.fn();
  const denied = Promise.withResolvers<Response>();
  vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
    if (init?.method && init.method !== "GET") { write(url, init.method); return denied.promise; }
    if (url === "/api/schedules") return Response.json({ hosts: [{
      connectionId: schedule.connectionId, connectionName: schedule.connectionName, online: true, error: null, schedules: [schedule],
    }] });
    if (url === path) return Response.json({ schedule });
    if (url === `${path}/logs`) return Response.json({ runs: [] });
    throw new Error(`Unexpected request: ${url}`);
  });
  await mount(createElement(Schedules, { connections: [] }));
  expect(button("删除")).toBeUndefined();
  const row = [...document.querySelectorAll("button")].find((node) => node.querySelector("strong")?.textContent === schedule.name);
  await click(row);
  await click(button("立即运行"));
  expect(button("确认运行")).toBeDefined();
  await click(button("取消"));
  await click(button("删除"));
  expect(document.querySelector('[role="dialog"]')?.textContent).toContain(schedule.connectionName);
  expect(write).not.toHaveBeenCalled();
  await click(button("确认删除"));
  expect(button("确认删除")?.disabled).toBe(true);
  expect(button("删除")?.disabled).toBe(true);
  expect(write).toHaveBeenCalledExactlyOnceWith(path, "DELETE");
  await act(async () => denied.resolve(Response.json({ error: { message: "删除失败" } }, { status: 500 })));
  expect(document.body.textContent).toContain("删除失败");
  expect(button("确认删除")?.disabled).toBe(false);
});
