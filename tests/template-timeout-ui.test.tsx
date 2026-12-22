// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, expect, it } from "vitest";
import type { ConnectionDto } from "@shared/dto/connection";
import type { WorkflowStageDto, WorkflowTemplateDto } from "@shared/dto/workflow";
import { LANGUAGE_STORAGE_KEY, LanguageProvider } from "../client/src/lib/language.js";
import { Templates } from "../client/src/views/templates.js";

let view: Root | null = null;

afterEach(async () => {
  await act(async () => view?.unmount());
  view = null;
  document.body.replaceChildren();
  localStorage.removeItem(LANGUAGE_STORAGE_KEY);
});

const connection: ConnectionDto = {
  id: "con_1", name: "本机", url: "ws://127.0.0.1:6767/ws", transport: "direct", place: "local",
  hasPassword: false, hasRelayKey: false, watchEnabled: true, injectFolioMcp: true, systemPrompt: "",
  connection: "connected", subscription: "healthy", freshness: "live", observedAt: null,
  retrying: false, nextRetryAt: null, retryAttempt: 0, lastError: null, compatWarning: null, agents: [], modelCatalog: null,
};

function stage(overrides: Partial<WorkflowStageDto> = {}): WorkflowStageDto {
  const createdAt = "2026-12-03T00:00:00.000Z";
  return {
    id: "wst_1", templateId: "tpl_1", position: 0, name: "开发", kind: "agent",
    promptTemplate: "", connectionId: null, cwd: null,
    provider: "omp/viate/grok-4.7", modeId: null, thinkingOptionId: null,
    modelCandidates: [{ provider: "omp/viate/grok-4.7", modeId: null, thinkingOptionId: null }],
    isolateWorkspace: false, autoAdvance: true, delaySeconds: null, waitUntil: null, waitUntilTime: null,
    waitTimezone: null, defaultRejectPosition: null, allowAgentEditTask: false,
    timeoutSeconds: null, timeoutEscalation: null, createdAt, updatedAt: createdAt,
    ...overrides,
    allowAgentSpawnTasks: overrides.allowAgentSpawnTasks ?? false,
    allowAgentEditFutureStages: overrides.allowAgentEditFutureStages ?? false,
    maxConcurrency: overrides.maxConcurrency ?? null,
    concurrencyKey: overrides.concurrencyKey ?? null,
  };
}

function template(stages: WorkflowStageDto[]): WorkflowTemplateDto {
  return {
    id: "tpl_1", name: "研发", description: "", catalogConnectionId: "con_1", maxRejects: 3,
    rejectLimitPrompt: "", archiveAgentOnStageDeliver: false,
    archiveWorkspaceOnWorkflowComplete: false, reuseStageAgent: false, version: 0,
    createdAt: "2026-12-03T00:00:00.000Z", updatedAt: "2026-12-03T00:00:00.000Z", stages,
  };
}

async function renderWith(templates: WorkflowTemplateDto[]) {
  const calls: { method: string; path: string; body: Record<string, unknown> | null }[] = [];
  globalThis.fetch = window.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const path = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const method = (init?.method ?? "GET").toUpperCase();
    const body = typeof init?.body === "string" ? JSON.parse(init.body) as Record<string, unknown> : null;
    calls.push({ method, path, body });
    if (path === "/api/templates" && method === "GET") return Response.json({ templates: templates.map((item) => ({ ...item })) });
    if (path === "/api/connections/con_1/catalog") return Response.json({ providers: [], workspaces: [], projects: [] });
    if (path === "/api/templates" && method === "POST") {
      return Response.json({ template: { ...(body ?? {}), id: "tpl_new", stages: body?.stages ?? [] } });
    }
    if (path.startsWith("/api/templates/") && method === "PATCH") {
      return Response.json({ template: { ...(body ?? {}), id: "tpl_1", stages: body?.stages ?? [] } });
    }
    return Response.json({});
  }) as typeof fetch;
  const host = document.createElement("div");
  document.body.appendChild(host);
  view = createRoot(host);
  localStorage.setItem(LANGUAGE_STORAGE_KEY, "en");
  await act(async () => {
    view?.render(createElement(LanguageProvider, null, createElement(Templates, { connections: [connection] })));
  });
  return { host, calls };
}

async function until(check: () => void) {
  for (let i = 0; i < 80; i += 1) {
    try {
      check();
      return;
    } catch {
      await act(async () => { await new Promise((resolve) => setTimeout(resolve, 10)); });
    }
  }
  check();
}

function button(root: ParentNode, label: string): HTMLButtonElement {
  const found = [...root.querySelectorAll("button")].find((item) => item.textContent?.trim() === label);
  if (!found) throw new Error(`missing button ${label}`);
  return found;
}

function control(root: ParentNode, label: string) {
  const field = [...root.querySelectorAll(".field")].find((item) => item.querySelector(".field-label")?.textContent?.replace(/\*$/, "").trim() === label);
  const found = field?.querySelector("input, select, textarea");
  if (!found) throw new Error(`missing field ${label}`);
  return found as HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement;
}

function setValue(found: HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement, value: string) {
  const prototype = found instanceof HTMLSelectElement ? HTMLSelectElement.prototype
    : found instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
  Object.getOwnPropertyDescriptor(prototype, "value")?.set?.call(found, value);
  found.dispatchEvent(new Event("input", { bubbles: true }));
  found.dispatchEvent(new Event("change", { bubbles: true }));
}

it("configures an agent-only timeout with a convenient unit and reminder mode", async () => {
  const { host, calls } = await renderWith([]);
  await until(() => button(host, "New template"));
  await act(async () => button(host, "New template").click());
  await act(async () => setValue(document.querySelector<HTMLSelectElement>('select[aria-label="Choose a host to load models"]')!, "con_1"));
  await act(async () => {
    setValue(control(host, "Template name"), "超时模板");
    setValue(control(host, "Stage name"), "开发");
    setValue(control(host, "Model 1"), "omp/viate/grok-4.7");
  });
  await act(async () => setValue(control(host, "Timeout threshold"), "2"));
  await act(async () => {
    setValue(control(host, "Unit"), "hours");
    setValue(control(host, "Escalation"), "inbox_and_notify");
  });
  const summary = host.querySelector("details.stage-advanced summary");
  expect(summary?.textContent).toMatch(/^Advanced settings/u);
  expect(summary?.textContent).toContain("Timeout: 2 hours");
  expect(summary?.textContent).toContain("Browser notification");
  await act(async () => button(host, "Create template").click());
  await until(() => {
    expect(calls.some((call) => call.method === "POST" && call.path === "/api/templates")).toBe(true);
  });
  const created = calls.find((call) => call.method === "POST" && call.path === "/api/templates");
  const stages = created?.body?.stages as Array<Record<string, unknown>>;
  expect(stages[0]).toMatchObject({ timeoutSeconds: 7200, timeoutEscalation: "inbox_and_notify" });
});

it("round-trips an arbitrary valid server threshold without rounding it", async () => {
  const { host, calls } = await renderWith([template([stage({ timeoutSeconds: 5000, timeoutEscalation: "inbox" })])]);
  await until(() => button(host, "Edit template"));
  await act(async () => button(host, "Edit template").click());
  expect(control(host, "Timeout threshold").value).toBe("5000");
  expect(control(host, "Unit").value).toBe("seconds");
  expect(control(host, "Escalation").value).toBe("inbox");
  await act(async () => button(host, "Save template").click());
  await until(() => {
    expect(calls.some((call) => call.method === "PATCH" && call.path === "/api/templates/tpl_1")).toBe(true);
  });
  const saved = calls.find((call) => call.method === "PATCH" && call.path === "/api/templates/tpl_1");
  const stages = saved?.body?.stages as Array<Record<string, unknown>>;
  expect(stages[0]).toMatchObject({ timeoutSeconds: 5000, timeoutEscalation: "inbox" });
});
