// @vitest-environment happy-dom
import { act, createElement, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { Events } from "../client/src/views/events.js";
import { TemplateAuditPanel } from "../client/src/views/template-audit-panel.js";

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

function button(label: string) {
  return [...document.querySelectorAll("button")].find((node) => node.textContent?.trim() === label);
}

it("shows a dry-run prediction without posting a real event", async () => {
  const calls: string[] = [];
  vi.stubGlobal("fetch", async (path: string, init?: RequestInit) => {
    calls.push(`${init?.method ?? "GET"} ${path}`);
    if (path === "/api/events/dry-run") return Response.json({ summaryText: "会新建任务。不会自动启动流程。" });
    if (String(path).startsWith("/api/events")) return Response.json({ events: [] });
    if (path === "/api/event-sources") return Response.json({ sources: [] });
    if (path === "/api/templates") return Response.json({ templates: [] });
    throw new Error(`unexpected ${path}`);
  });
  await mount(createElement(Events, { projects: [], onOpenTask: () => {} }));
  await act(async () => button("手动模拟投递")!.click());
  const form = document.querySelector("form")!;
  const set = (name: string, value: string) => {
    const input = form.querySelector<HTMLInputElement>(`[name="${name}"]`)!;
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  };
  set("externalKey", "EXT-1");
  set("title", "试运行标题");
  set("eventType", "issue");
  const sourceType = form.querySelector<HTMLSelectElement>('[name="sourceTypeMode"]')!;
  sourceType.value = "generic";
  sourceType.dispatchEvent(new Event("change", { bubbles: true }));
  await act(async () => form.dispatchEvent(new SubmitEvent("submit", { bubbles: true, cancelable: true, submitter: button("试运行")! })));
  expect(calls.some((call) => call.startsWith("POST /api/events/dry-run"))).toBe(true);
  expect(calls.some((call) => call.startsWith("POST /api/events/ingest"))).toBe(false);
  expect(document.body.textContent).toContain("会新建任务");
  expect(document.body.textContent).toContain("试运行没有创建任务");
});

it("loads template change history only after the panel is opened", async () => {
  const calls: string[] = [];
  vi.stubGlobal("fetch", async (path: string) => {
    calls.push(path);
    if (path === "/api/templates/tpl_1/audits") {
      return Response.json({ audits: [{ id: "aud_1", action: "workflow_template.created", actorName: "User", origin: "human_rest", createdAt: "2026-01-01T00:00:00.000Z", diff: { op: "create" } }] });
    }
    if (path === "/api/templates/tpl_2/audits") return Response.json({ audits: [] });
    throw new Error(`unexpected ${path}`);
  });
  await mount(createElement(TemplateAuditPanel, { templateId: "tpl_1", language: "zh-CN" }));
  expect(calls).toEqual([]);
  await act(async () => button("变更记录")!.click());
  expect(calls).toEqual(["/api/templates/tpl_1/audits"]);
  expect(document.body.textContent).toContain("workflow_template.created");
  expect(document.body.textContent).toContain("User");
  await act(async () => root?.render(createElement(TemplateAuditPanel, { templateId: "tpl_2", language: "zh-CN" })));
  expect(document.body.textContent).not.toContain("workflow_template.created");
  await act(async () => button("变更记录")!.click());
  expect(calls).toContain("/api/templates/tpl_2/audits");
  expect(document.body.textContent).toContain("还没有变更记录");
});
